import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  AcpxSessionHost,
  type AcpSessionConfigOption,
} from '@codycodeagent/cody-web-core/acp'
import {
  closeAcpSession,
  createAcpProductSession,
  emitAcpUpdate,
  executionCwd,
  requestAcpPermission,
  resolveAcpApproval,
  subscribeAcpEvents,
  type AcpProductSession,
} from './acpConversation.js'
import { interruptAcpTurn, submitAcpTurn, type PreparedAcpPrompt } from './acpTurn.js'
import type {
  ConversationHandle,
  CodyWorkRuntime,
  CodexRuntimeInfo,
  CreateConversationRequest,
  ListNativeThreadsRequest,
  NativeThreadSummary,
  ReadConversationRequest,
  ReasoningEffort,
  RuntimeComposerOptions,
  RuntimeContext,
  RuntimeConversationSnapshot,
  RuntimeEvent,
  RuntimePermissionMode,
  RuntimeSkillCatalogEntry,
  RuntimeSkillCatalogRequest,
  SendTurnRequest,
  SendTurnResult,
  SubmitTurnResult,
  WorkspaceCheckRequest,
  WorkspaceCheckResult,
  WorkspaceInitializationRequest,
  WorkspaceInitializationResult,
} from './protocol.js'
import { WORKBENCH_RUNTIME_PROTOCOL_VERSION } from './protocol.js'
import { resolveEffectivePolicy, resolveInstructionBundle } from './policy.js'

type TraeOptions = { command?: string; env?: NodeJS.ProcessEnv }
const TRAE_MODEL_NETWORK_FAILURE = /(?:connection failed:\s*error sending request|^internal error$)/i

export function presentTraeFailure(error: unknown): { message: string; code?: string } {
  const original = error instanceof Error ? error.message : String(error)
  // ACP normalizes a remote prompt rejection to "Internal error" in some
  // implementations, discarding Trae's original "error sending request"
  // detail. This adapter owns only Trae prompt failures, so present both forms
  // as the same actionable network recovery instead of leaking a dead-end
  // generic message into the browser or a remote channel.
  if (TRAE_MODEL_NETWORK_FAILURE.test(original)) {
    return {
      message: 'Trae 模型网络连接失败，请检查 CodyWork 的 NO_PROXY 直连配置后重试。',
      code: 'trae_model_network_connection_failed',
    }
  }
  return { message: original }
}

function isSelectOption(option: AcpSessionConfigOption): option is Extract<AcpSessionConfigOption, { type: 'select' }> { return option.type === 'select' }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function finiteNumber(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function supportsImage(session: AcpProductSession): boolean { return AcpxSessionHost.supportsImage(session.acp) }

/**
 * Trae owns an ACP process per attached CodyWork conversation. Trae ACP is
 * single-session per process, so sharing a process here would silently break
 * concurrent CodyWork conversations. The adapter never writes an alternate
 * conversation transcript: ACP session state is the durable authority.
 */
export class CodyWorkTraeRuntime implements CodyWorkRuntime {
  private readonly sessions = new Map<string, AcpProductSession>()
  private readonly acp: AcpxSessionHost

  constructor(options: TraeOptions = {}) {
    this.acp = new AcpxSessionHost({
      command: options.command?.trim() || globalThis.process.env.CODY_TRAE_COMMAND?.trim() || 'traex acp serve',
      env: options.env,
      clientName: 'codywork',
    })
  }

  async checkConnection(): Promise<CodexRuntimeInfo> {
    await this.acp.probe()
    return this.getInfo()
  }
  async getInfo(): Promise<CodexRuntimeInfo> { return { runtimeVersion: 'trae-acpx', protocolVersion: WORKBENCH_RUNTIME_PROTOCOL_VERSION } }
  diagnostics() { return { runtime: 'trae', activeSessions: this.acp.size } }
  async checkWorkspace(request: WorkspaceCheckRequest): Promise<WorkspaceCheckResult> {
    return { status: existsSync(request.workspacePath) ? 'ready' : 'error', present: existsSync(request.workspacePath) ? [request.workspacePath] : [], missing: existsSync(request.workspacePath) ? [] : [request.workspacePath], message: existsSync(request.workspacePath) ? 'Trae ACP 使用 CodyWork Workspace' : 'Workspace 不存在' }
  }
  async initializeWorkspace(request: WorkspaceInitializationRequest): Promise<WorkspaceInitializationResult> {
    const context: RuntimeContext = {
      workspacePath: request.workspacePath,
      instructionBundle: resolveInstructionBundle({ workspacePath: request.workspacePath, platformInstructions: request.instruction }),
      effectivePolicy: resolveEffectivePolicy({ workspacePath: request.workspacePath, writableRoots: [request.workspacePath], shell: 'allowlist', approval: 'none' }),
    }
    const conversation = await this.createConversation({ conversationId: `workspace-setup-${randomUUID()}`, context })
    try {
      const result = await this.sendTurn({ conversation, prompt: request.instruction, ...(request.onEvent ? { onEvent: request.onEvent } : {}) })
      return { status: 'initialized', message: result.finalText || 'Trae 已完成 Workspace 初始化。' }
    } finally { this.releaseConversation(conversation) }
  }

  async createConversation(request: CreateConversationRequest): Promise<ConversationHandle> {
    const id = request.conversationId ?? `conversation-${randomUUID()}`
    if (this.sessions.has(id)) return this.requireById(id).handle
    return this.startSession(id, request.context)
  }

  async resumeConversation(request: CreateConversationRequest & { nativeId: string }): Promise<ConversationHandle> {
    const existing = this.sessions.get(request.conversationId ?? '')
    if (existing) {
      if (existing.handle.nativeId !== request.nativeId) throw new Error('会话绑定与请求的原生 Session 不一致')
      return existing.handle
    }
    return this.startSession(request.conversationId ?? `conversation-${randomUUID()}`, request.context, request.nativeId)
  }

  async renameConversation(_conversation: ConversationHandle, _title: string): Promise<void> {
    // ACP v1 does not expose a standard session-title mutation. Pretending to
    // support it would create a product/native title split, so retain the
    // CodyWork title only and leave the native session untouched.
  }

  async readConversationSnapshot(request: ReadConversationRequest): Promise<RuntimeConversationSnapshot> {
    let session = this.sessions.get(request.conversationId)
    if (!session) await this.resumeConversation({ conversationId: request.conversationId, nativeId: request.nativeId, context: request.context })
    session = this.requireById(request.conversationId)
    if (session.handle.nativeId !== request.nativeId) throw new Error('会话绑定与请求的原生 Session 不一致')
    // ACP `session/load` restores the native session into this process. Events
    // below are only the active connection watermark, never persisted by CodyWork.
    return { events: [...session.events], watermark: session.watermark }
  }

  sessionSnapshot(conversation: ConversationHandle) {
    const session = this.sessions.get(conversation.id)
    if (!session || session.handle.nativeId !== conversation.nativeId || session.closed) return null
    return {
      bindingId: session.handle.id,
      threadId: session.handle.nativeId,
      activeTurnId: session.activeTurn?.id ?? '',
      pendingRequestCount: session.approvals.size,
      attached: true,
      runtimeAvailable: true,
      quarantinedReason: '',
    }
  }

  subscribeConversation(conversation: ConversationHandle, listener: (event: RuntimeEvent) => void): () => void { return subscribeAcpEvents(this.require(conversation), listener) }

  async listNativeThreads(request: ListNativeThreadsRequest): Promise<NativeThreadSummary[]> {
    return (await this.acp.list(executionCwd(request.context)))
      .map(item => ({ nativeId: item.sessionId, preview: item.title ?? item.sessionId, ...(item.cwd ? { cwd: item.cwd } : {}) }))
  }

  async getComposerOptions(context: RuntimeContext): Promise<RuntimeComposerOptions> {
    const session = await this.createEphemeralSession(context)
    try {
      const models = this.models(session.acp.configOptions)
      // ACP exposes mode config metadata, but this adapter has no stable
      // mapping to apply it to a Turn yet. Do not surface a selectable plan
      // control until that mapping exists.
      const collaborationModes: RuntimeComposerOptions['collaborationModes'] = []
      return {
        provider: { type: 'trae', label: 'Trae ACP' },
        capabilities: {
          modelSelection: models.length > 0,
          // ACP config selection is not a reasoning-effort input. Do not
          // label an arbitrary default as supported reasoning.
          reasoning: false,
          structuredSkills: false,
          imageInput: supportsImage(session),
          nativeSessionList: Boolean(session.acp.capabilities.sessionCapabilities?.list)
            && Boolean(session.acp.capabilities.loadSession || session.acp.capabilities.sessionCapabilities?.resume),
          planMode: false,
          // ACP v1 does not advertise a separate steer operation.
          steer: false,
          append: false,
          questions: false,
          // TraeX owns collection through its ai-contribution plugin. CodyWork
          // reads its durable delivery receipts instead of fabricating reports.
          aiCodeReports: true,
        },
        models,
        skills: [],
        collaborationModes,
      }
    } finally { this.releaseConversation(session.handle) }
  }
  async listSkillCatalog(_request: RuntimeSkillCatalogRequest): Promise<RuntimeSkillCatalogEntry[]> {
    // Trae discovers Skills through its own workspace rules. ACP v1 has no
    // provider-authoritative Skills catalog, so returning an empty catalog is
    // truthful and does not invent unsupported structured skill inputs.
    return []
  }
  async resolveSkills(_context: RuntimeContext, skillIds: string[]): Promise<Array<{ name: string; path: string }>> {
    if (skillIds.length) throw new Error('当前 Trae ACP 未提供结构化 Skill 输入能力')
    return []
  }
  async setPermission(conversation: ConversationHandle, mode: RuntimePermissionMode): Promise<void> { this.require(conversation).mode = mode }
  async updateContext(conversation: ConversationHandle, context: RuntimeContext): Promise<void> { this.require(conversation).context = context }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> { return this.submitTurn(request).completed }
  submitTurn(request: SendTurnRequest): SubmitTurnResult {
    const session = this.require(request.conversation)
    return submitAcpTurn(this.acp, session, request, {
      preparingLabel: '正在准备 Trae 请求…',
      prepare: turn => this.preparePrompt(session, turn),
      presentFailure: presentTraeFailure,
    })
  }

  async interrupt(conversation: ConversationHandle): Promise<{ supported: boolean }> {
    const session = this.require(conversation)
    return interruptAcpTurn(this.acp, session, () => this.sessions.delete(session.handle.id))
  }

  releaseConversation(conversation: ConversationHandle): void {
    const session = this.sessions.get(conversation.id)
    if (!session) return
    this.sessions.delete(conversation.id)
    void closeAcpSession(this.acp, session).catch(() => undefined)
  }
  async respondApproval(conversation: ConversationHandle, approvalId: string, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    resolveAcpApproval(this.require(conversation), approvalId, outcome, '待处理的 Trae 授权请求不存在')
  }

  async respondQuestion(_conversation: ConversationHandle, _requestId: string, _answer: unknown): Promise<void> { throw new Error('当前 Trae ACP 未提供 CodyWork 问答映射') }
  async close(): Promise<void> { await Promise.all([...this.sessions.values()].map(session => closeAcpSession(this.acp, session))); this.sessions.clear() }

  private async startSession(id: string, context: RuntimeContext, nativeId?: string): Promise<ConversationHandle> {
    const cwd = executionCwd(context)
    const acp = await this.acp.open({
      bindingId: id,
      cwd,
      ...(nativeId ? { sessionId: nativeId } : {}),
    })
    const existing = this.sessions.get(id)
    if (existing?.acp === acp) return existing.handle
    const session = createAcpProductSession(id, context, acp)
    this.sessions.set(id, session)
    this.acp.subscribe(acp, update => emitAcpUpdate(session, update, 'Trae 正在生成回复…'))
    this.acp.setPermissionHandler(acp, request =>
      requestAcpPermission(session, session.activeTurn?.permissionMode ?? session.mode, request.options, request.toolCall))
    return session.handle
  }

  private async createEphemeralSession(context: RuntimeContext): Promise<AcpProductSession> {
    const handle = await this.createConversation({ conversationId: `composer-options-${randomUUID()}`, context })
    return this.require(handle)
  }
  private async preparePrompt(session: AcpProductSession, request: SendTurnRequest): Promise<PreparedAcpPrompt> {
    if (request.localImages?.length && !supportsImage(session)) throw new Error('当前 Trae ACP 未声明图片 Prompt 能力')
    if (request.settings?.skills?.length) throw new Error('当前 Trae ACP 未提供结构化 Skill 输入能力')
    if (request.mode === 'steer') throw new Error('当前 Trae ACP 未提供引导当前 Turn 的能力；请使用排队发送')
    if (request.settings?.reasoningEffort) throw new Error('当前 Trae ACP 未提供推理程度配置')
    if (request.settings?.collaborationMode === 'plan') throw new Error('当前 Trae ACP 未提供 Plan 模式配置')
    if (request.settings?.model?.trim()) await this.setModel(session, request.settings.model.trim())
    const instructions = session.context.instructionBundle.systemInstructions
    return { text: instructions ? `${instructions}\n\n---\n\n${request.prompt}` : request.prompt }
  }

  private require(conversation: ConversationHandle): AcpProductSession { const session = this.sessions.get(conversation.id); if (!session || session.handle.nativeId !== conversation.nativeId || session.closed) throw new Error('Trae conversation runtime is not available'); return session }
  private requireById(id: string): AcpProductSession { const session = this.sessions.get(id); if (!session) throw new Error('Trae conversation runtime is not available'); return session }
  private models(options: AcpSessionConfigOption[]): RuntimeComposerOptions['models'] {
    const model = options.find(option => option.id === 'model' || option.category === 'model')
    if (!model || !isSelectOption(model)) return []
    const values = model.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
    return values.map(value => {
      const metadata = this.modelMetadata(value._meta)
      return {
        id: value.value,
        label: value.name,
        description: value.description ?? '',
        ...(metadata ? { metadata } : {}),
        isDefault: value.value === model.currentValue,
        defaultReasoningEffort: 'none' as ReasoningEffort,
        supportedReasoningEfforts: [] as ReasoningEffort[],
      }
    })
  }
  private modelMetadata(meta: unknown): RuntimeComposerOptions['models'][number]['metadata'] {
    if (!isRecord(meta) || !isRecord(meta.trae)) return undefined
    const trae = meta.trae
    const contextWindow = finiteNumber(trae.contextWindow)
    const maxContextWindow = finiteNumber(trae.maxContextWindow)
    const load = isRecord(trae.load) ? finiteNumber(trae.load.percent) : undefined
    const supportsMaxMode = typeof trae.supportsMaxMode === 'boolean' ? trae.supportsMaxMode : undefined
    const rawQuota = isRecord(trae.weeklyQuota) ? trae.weeklyQuota : undefined
    const weeklyQuota = rawQuota && typeof rawQuota.applies === 'boolean' && typeof rawQuota.isDepleted === 'boolean'
      ? {
          applies: rawQuota.applies,
          isDepleted: rawQuota.isDepleted,
          ...(finiteNumber(rawQuota.usedPercent) !== undefined ? { usedPercent: finiteNumber(rawQuota.usedPercent) } : {}),
          ...(finiteNumber(rawQuota.remainingPercent) !== undefined ? { remainingPercent: finiteNumber(rawQuota.remainingPercent) } : {}),
          ...(finiteNumber(rawQuota.resetTime) !== undefined ? { resetTime: finiteNumber(rawQuota.resetTime) } : {}),
        }
      : undefined
    if (contextWindow === undefined && maxContextWindow === undefined && load === undefined && supportsMaxMode === undefined && !weeklyQuota) return undefined
    return {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
      ...(supportsMaxMode !== undefined ? { supportsMaxMode } : {}),
      ...(load !== undefined ? { loadPercent: load } : {}),
      ...(weeklyQuota ? { weeklyQuota } : {}),
    }
  }
  private async setModel(session: AcpProductSession, model: string): Promise<void> {
    const option = session.acp.configOptions.find(value => value.id === 'model' || value.category === 'model')
    if (!option || !isSelectOption(option)) throw new Error('当前 Trae ACP 未提供模型选择配置')
    const values = option.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
    // ACP's machine value is authoritative. Accepting the display name as a
    // fallback keeps a browser with a previously-cached picker compatible
    // when a provider changes model id casing or aliases between releases.
    const selected = values.find(value => value.value === model) ?? values.find(value => value.name === model)
    if (!selected) throw new Error(`当前 Trae ACP 不支持模型：${model}`)
    if (selected.value === option.currentValue) return
    await this.acp.setConfigOption(session.acp, option.id, selected.value)
  }
}

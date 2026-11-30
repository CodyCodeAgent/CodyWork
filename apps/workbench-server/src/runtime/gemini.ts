import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { isImageAttachment, materializeAttachmentText, parseAttachmentText } from '@codycodeagent/cody-web-core/composer'
import {
  AcpxSessionHost,
  splitAcpCommand,
  type AcpxSession,
  type AcpSessionConfigOption,
} from '@codycodeagent/cody-web-core/acp'
import {
  closeAcpSession,
  createAcpProductSession,
  emitAcpUpdate,
  executionCwd,
  requestAcpPermission,
  resolveAcpApproval,
  restoreAcpMessages,
  subscribeAcpEvents,
  type AcpProductSession,
} from './acpConversation.js'
import { interruptAcpTurn, settlesWithin, submitAcpTurn, type PreparedAcpPrompt } from './acpTurn.js'
import { discoverSkillDirectories } from '../services/skills.js'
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

export const DEFAULT_ANTIGRAVITY_CLI_COMMAND = 'agy acp'
export const DEFAULT_GEMINI_CLI_COMMAND = DEFAULT_ANTIGRAVITY_CLI_COMMAND
const INITIAL_CONTEXT_SEPARATOR = '\n\n---\n\n首次会话背景与阅读指引（请先了解必要背景，再处理上面的用户消息）\n\n'

export type GeminiOptions = {
  command?: string
  env?: NodeJS.ProcessEnv
  resolveHistoryImagePaths?: (conversation: ConversationHandle, ids: readonly string[]) => string[]
  initialContext?: {
    isSent(conversation: ConversationHandle): boolean
    markSent(conversation: ConversationHandle): void
  }
}

type ProductSession = AcpProductSession & { initialContextSent: boolean }

const GEMINI_AUTH_FAILURE = /(?:api[_ -]?key|unauthenticated|unauthorized|login required|401|403|permission_denied)/i
const GEMINI_NETWORK_FAILURE = /(?:econnrefused|enotfound|etimedout|fetch failed|network|socket hang up|error sending request)/i
const GEMINI_NOT_FOUND = /(?:enoent|not found|command not found)/i

export function presentGeminiFailure(error: unknown): { message: string; code?: string } {
  const original = error instanceof Error ? error.message : String(error)
  if (/location_not_eligible|unsupported_location|location is not supported|location is not eligible|not currently available in your location/i.test(original)) {
    return { message: 'Google 拒绝了模型请求的地区资格，请检查 Google 账号关联地区和 API 出口。', code: 'gemini_location_ineligible' }
  }
  if (GEMINI_NOT_FOUND.test(original)) {
    return {
      message: '未找到 Antigravity CLI 可执行文件（agy），请先安装 Antigravity CLI 或在 Runtime 设置中配置 agy acp 命令路径。',
      code: 'gemini_cli_not_found',
    }
  }
  if (GEMINI_AUTH_FAILURE.test(original)) {
    return {
      message: 'Antigravity CLI 鉴权失败，请先在终端运行 agy（或 agy acp --login）完成 Google 登录，或配置 GEMINI_API_KEY 后重试。',
      code: 'gemini_auth_failed',
    }
  }
  if (GEMINI_NETWORK_FAILURE.test(original)) {
    return {
      message: 'Antigravity CLI 网络连接失败，请检查代理配置（.runtime/codywork.network.env）后重试。',
      code: 'gemini_network_failed',
    }
  }
  return { message: original }
}

function isSelectOption(option: AcpSessionConfigOption): option is Extract<AcpSessionConfigOption, { type: 'select' }> {
  return option.type === 'select'
}

function supportsImage(session: ProductSession): boolean {
  return AcpxSessionHost.supportsImage(session.acp)
}

/**
 * Gemini CLI ACP runtime adapter.
 * Each attached CodyWork conversation owns an isolated `gemini --acp` process
 * via CodyWebCore's provider-neutral AcpxSessionHost.
 */
function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function searchPathEntries(env: NodeJS.ProcessEnv): string[] {
  const entries = (env.PATH ?? globalThis.process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const home = env.HOME ?? globalThis.process.env.HOME
  if (home) {
    const localBin = join(home, '.local', 'bin')
    if (!entries.includes(localBin)) entries.push(localBin)
  }
  return entries
}

function commandExistsInEnv(rawCommand: string, env: NodeJS.ProcessEnv): boolean {
  const { command } = splitAcpCommand(rawCommand)
  if (isAbsolute(command) || command.includes('/')) return isExecutableFile(command)
  return searchPathEntries(env).some(dir => isExecutableFile(join(dir, command)))
}

export class CodyWorkGeminiRuntime implements CodyWorkRuntime {
  private readonly sessions = new Map<string, ProductSession>()
  private readonly acp: AcpxSessionHost
  private readonly resolvedCommand: string
  private readonly resolvedEnv: NodeJS.ProcessEnv

  constructor(private readonly options: GeminiOptions = {}) {
    this.resolvedCommand = options.command?.trim()
      || globalThis.process.env.CODY_ANTIGRAVITY_COMMAND?.trim()
      || globalThis.process.env.CODY_GEMINI_COMMAND?.trim()
      || DEFAULT_ANTIGRAVITY_CLI_COMMAND
    const apiKey = options.env?.GEMINI_API_KEY
      ?? globalThis.process.env.CODY_GEMINI_API_KEY
      ?? globalThis.process.env.GEMINI_API_KEY
    const baseEnv: NodeJS.ProcessEnv = {
      ...globalThis.process.env,
      ...options.env,
      ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
    }
    const enrichedPath = searchPathEntries(baseEnv).join(delimiter)
    this.resolvedEnv = { ...baseEnv, PATH: enrichedPath }
    this.acp = new AcpxSessionHost({
      command: this.resolvedCommand,
      env: {
        ...options.env,
        PATH: enrichedPath,
        ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
      },
      clientName: 'codywork',
    })
  }

  private assertCommandAvailable(): void {
    if (!commandExistsInEnv(this.resolvedCommand, this.resolvedEnv)) {
      throw new Error(presentGeminiFailure(new Error(`spawn ${this.resolvedCommand} ENOENT`)).message)
    }
  }

  async checkConnection(): Promise<CodexRuntimeInfo> {
    this.assertCommandAvailable()
    try {
      await this.acp.probe()
      return this.getInfo()
    } catch (error) {
      throw new Error(presentGeminiFailure(error).message)
    }
  }

  async getInfo(): Promise<CodexRuntimeInfo> {
    return { runtimeVersion: 'antigravity-cli-acp', protocolVersion: WORKBENCH_RUNTIME_PROTOCOL_VERSION }
  }

  async checkModelAccess() {
    let installed = false
    let connected = false
    let session: AcpxSession | undefined
    let cwd: string | undefined
    try {
      this.assertCommandAvailable()
      installed = true
      await this.acp.probe(10_000)
      connected = true
      cwd = mkdtempSync(join(tmpdir(), 'codywork-gemini-check-'))
      session = await this.acp.open({ bindingId: `gemini-check-${randomUUID()}`, cwd, timeoutMs: 15_000 })
      this.acp.setPermissionHandler(session, () => null)
      let responseText = ''
      this.acp.subscribe(session, update => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') responseText += update.content.text
      })
      const prompt = this.acp.prompt(session, [{ type: 'text', text: 'Reply with exactly OK. Do not use tools or access files.' }])
      if (!(await settlesWithin(prompt, 25_000))) throw new Error('Gemini 模型请求超时')
      const response = await prompt
      if (response.stopReason === 'cancelled') throw new Error('Gemini 模型请求已取消')
      if (responseText.trim() !== 'OK') {
        const failure = presentGeminiFailure(responseText)
        return { installed, connected, modelReady: false, ...(failure.code ? failure : { message: 'Gemini 没有返回预期的测试结果' }) }
      }
      return { installed, connected, modelReady: true }
    } catch (cause) {
      return { installed, connected, modelReady: false, ...presentGeminiFailure(cause) }
    } finally {
      if (session) await this.acp.close(session)
      if (cwd) rmSync(cwd, { recursive: true, force: true })
    }
  }

  diagnostics() {
    return { runtime: 'gemini', activeSessions: this.acp.size }
  }

  async checkWorkspace(request: WorkspaceCheckRequest): Promise<WorkspaceCheckResult> {
    const ok = existsSync(request.workspacePath)
    return {
      status: ok ? 'ready' : 'error',
      present: ok ? [request.workspacePath] : [],
      missing: ok ? [] : [request.workspacePath],
      message: ok ? 'Gemini CLI ACP 使用 CodyWork Workspace' : 'Workspace 不存在',
    }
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
      return { status: 'initialized', message: result.finalText || 'Gemini CLI 已完成 Workspace 初始化。' }
    } finally {
      this.releaseConversation(conversation)
    }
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
    // ACP v1 does not standardize remote session title mutation; keep title in CodyWork.
  }

  async readConversationSnapshot(request: ReadConversationRequest): Promise<RuntimeConversationSnapshot> {
    let session = this.sessions.get(request.conversationId)
    if (!session) await this.resumeConversation({ conversationId: request.conversationId, nativeId: request.nativeId, context: request.context })
    session = this.requireById(request.conversationId)
    if (session.handle.nativeId !== request.nativeId) throw new Error('会话绑定与请求的原生 Session 不一致')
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

  subscribeConversation(conversation: ConversationHandle, listener: (event: RuntimeEvent) => void): () => void {
    return subscribeAcpEvents(this.require(conversation), listener)
  }

  async listNativeThreads(request: ListNativeThreadsRequest): Promise<NativeThreadSummary[]> {
    this.assertCommandAvailable()
    try {
      return (await this.acp.list(executionCwd(request.context)))
        .map(item => ({ nativeId: item.sessionId, preview: item.title ?? item.sessionId, ...(item.cwd ? { cwd: item.cwd } : {}) }))
    } catch (error) {
      throw new Error(presentGeminiFailure(error).message)
    }
  }

  async getComposerOptions(context: RuntimeContext): Promise<RuntimeComposerOptions> {
    const session = await this.createEphemeralSession(context)
    try {
      const models = this.models(session.acp.configOptions)
      const skills = await this.sessionSkills(session)
      return {
        provider: { type: 'gemini', label: 'Gemini (Antigravity)' },
        capabilities: {
          modelSelection: models.length > 0,
          reasoning: false,
          structuredSkills: skills.some(skill => skill.enabled),
          imageInput: supportsImage(session),
          nativeSessionList: Boolean(session.acp.capabilities.sessionCapabilities?.list)
            && Boolean(session.acp.capabilities.loadSession || session.acp.capabilities.sessionCapabilities?.resume),
          planMode: false,
          steer: false,
          append: false,
          questions: false,
          aiCodeReports: false,
        },
        models,
        skills,
        collaborationModes: [],
      }
    } finally {
      this.releaseConversation(session.handle)
    }
  }

  private skillCandidates(workspacePath: string, demandPath?: string): RuntimeSkillCatalogEntry[] {
    const roots = [...new Set([demandPath, workspacePath].filter((path): path is string => Boolean(path)))]
    const skills = roots.flatMap(root => discoverSkillDirectories(join(root, '.agents', 'skills'), root, 'repo'))
    const home = this.resolvedEnv.HOME ?? this.resolvedEnv.USERPROFILE
    if (home) {
      for (const root of ['.gemini/antigravity-cli/skills', '.gemini/skills', '.gemini/config/skills']) {
        skills.push(...discoverSkillDirectories(join(home, root), join(home, '.gemini'), 'user'))
      }
    }
    return [...new Map(skills.map(skill => [skill.id, skill])).values()]
  }

  private async sessionSkills(session: ProductSession): Promise<RuntimeSkillCatalogEntry[]> {
    const commands = await this.acp.listAvailableCommands(session.acp)
    const names = new Set(commands.map(command => command.name))
    const candidates = this.skillCandidates(session.context.workspacePath, session.context.demandPath)
    const counts = new Map<string, number>()
    for (const skill of candidates) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
    return candidates.filter(skill => names.has(skill.name) && counts.get(skill.name) === 1)
  }

  async listSkillCatalog(request: RuntimeSkillCatalogRequest): Promise<RuntimeSkillCatalogEntry[]> {
    const { workspacePath, demandPath } = request
    const session = await this.createEphemeralSession({
      workspacePath, ...(demandPath ? { demandPath } : {}),
      instructionBundle: resolveInstructionBundle({ workspacePath, demandPath }),
      effectivePolicy: resolveEffectivePolicy({ workspacePath, writableRoots: [], shell: 'disabled' }),
    })
    try {
      return await this.sessionSkills(session)
    } finally {
      this.releaseConversation(session.handle)
    }
  }

  async resolveSkills(context: RuntimeContext, skillIds: string[]): Promise<Array<{ name: string; path: string }>> {
    if (!skillIds.length) return []
    if (skillIds.length !== 1) throw new Error('Gemini 每条消息可选择一个 Skill')
    const skill = this.skillCandidates(context.workspacePath, context.demandPath)
      .find(candidate => candidate.enabled && candidate.id === skillIds[0])
    if (!skill) throw new Error('Skill 不存在、已禁用或不适用于当前 Gemini 会话')
    return [{ name: skill.name, path: skill.id }]
  }

  async setPermission(conversation: ConversationHandle, mode: RuntimePermissionMode): Promise<void> {
    this.require(conversation).mode = mode
  }

  async updateContext(conversation: ConversationHandle, context: RuntimeContext): Promise<void> {
    this.require(conversation).context = context
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    return this.submitTurn(request).completed
  }

  submitTurn(request: SendTurnRequest): SubmitTurnResult {
    const session = this.require(request.conversation)
    return submitAcpTurn(this.acp, session, request, {
      preparingLabel: '正在准备 Antigravity 请求',
      prepare: turn => this.preparePrompt(session, turn),
      presentFailure: presentGeminiFailure,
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
    resolveAcpApproval(this.require(conversation), approvalId, outcome, '待处理的 Gemini CLI 授权请求不存在')
  }

  async respondQuestion(_conversation: ConversationHandle, _requestId: string, _answer: unknown): Promise<void> {
    throw new Error('当前 Gemini CLI ACP 未提供 CodyWork 问答映射')
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(session => closeAcpSession(this.acp, session)))
    this.sessions.clear()
  }

  private async startSession(id: string, context: RuntimeContext, nativeId?: string): Promise<ConversationHandle> {
    this.assertCommandAvailable()
    const cwd = executionCwd(context)
    let acp: AcpxSession
    try {
      acp = await this.acp.open({ bindingId: id, cwd, timeoutMs: 20_000, ...(nativeId ? { sessionId: nativeId, replayHistory: true } : {}) })
    } catch (error) {
      throw new Error(presentGeminiFailure(error).message)
    }
    const existing = this.sessions.get(id)
    if (existing?.acp === acp) return existing.handle
    const base = createAcpProductSession(id, context, acp)
    const session: ProductSession = {
      ...base,
      initialContextSent: Boolean(nativeId && this.options.initialContext?.isSent(base.handle)),
    }
    restoreAcpMessages(session, acp.historyUpdates, nativeText => {
      const separatorIndex = nativeText.indexOf(INITIAL_CONTEXT_SEPARATOR)
      const visibleText = separatorIndex === -1 ? nativeText : nativeText.slice(0, separatorIndex)
      const { text, attachments } = parseAttachmentText(visibleText)
      const imageIds = attachments.filter(isImageAttachment).map(file => file.id)
      const images = imageIds.length ? this.options.resolveHistoryImagePaths?.(session.handle, imageIds) : undefined
      return {
        text: materializeAttachmentText(text, attachments.filter(file => !isImageAttachment(file))),
        ...(images?.length ? { images } : {}),
      }
    })
    this.sessions.set(id, session)
    this.acp.subscribe(acp, update => emitAcpUpdate(session, update, 'Gemini CLI 正在生成回复…'))
    this.acp.setPermissionHandler(acp, request =>
      requestAcpPermission(session, session.mode, request.options, request.toolCall))
    return session.handle
  }

  private async createEphemeralSession(context: RuntimeContext): Promise<ProductSession> {
    const handle = await this.createConversation({ conversationId: `composer-options-${randomUUID()}`, context })
    return this.require(handle)
  }

  private async preparePrompt(session: ProductSession, request: SendTurnRequest): Promise<PreparedAcpPrompt> {
    if (request.localImages?.length && !supportsImage(session)) throw new Error('当前 Gemini CLI ACP 未声明图片 Prompt 能力')
    const selected = request.settings?.skills ?? []
    if (selected.length > 1) throw new Error('Gemini 每条消息可选择一个 Skill')
    const skill = selected[0]
    if (skill && !(await this.sessionSkills(session)).some(candidate => candidate.enabled && candidate.id === skill.path && candidate.name === skill.name)) {
      throw new Error(`当前 Gemini 会话未发现 Skill「${skill.name}」，请确认后重试`)
    }
    if (request.settings?.reasoningEffort) throw new Error('当前 Gemini CLI ACP 未提供推理程度配置')
    if (request.settings?.collaborationMode === 'plan') throw new Error('当前 Gemini CLI ACP 未提供 Plan 模式配置')
    if (request.mode === 'steer') throw new Error('当前 Gemini CLI ACP 未提供引导当前 Turn 的能力；请使用排队发送')
    if (request.settings?.model?.trim()) await this.setModel(session, request.settings.model.trim())
    // Antigravity replays the text portion of a native prompt. Keep opaque image
    // references there and deliver the actual image bytes in ACP image blocks.
    const imageReferences = (request.localImages ?? []).flatMap(({ id, name, mimeType }) =>
      id && name && mimeType ? [{ id, name, mimeType }] : [])
    const original = parseAttachmentText(request.prompt)
    const prompt = imageReferences.length
      ? materializeAttachmentText(original.text, [...original.attachments, ...imageReferences])
      : request.prompt
    const instructions = session.initialContextSent ? '' : session.context.instructionBundle.systemInstructions
    const promptText = instructions
      ? `${prompt}${INITIAL_CONTEXT_SEPARATOR}${instructions}`
      : prompt
    return {
      text: skill ? `/${skill.name} ${promptText}` : promptText,
      ...(skill ? { skills: [skill] } : {}),
      ...(instructions ? { onCompleted: () => this.markInitialContextSent(session) } : {}),
    }
  }

  private markInitialContextSent(session: ProductSession): void {
    session.initialContextSent = true
    try {
      this.options.initialContext?.markSent(session.handle)
    } catch (error) {
      console.error('[codywork] failed to persist Gemini session initialization:', error)
    }
  }

  private require(conversation: ConversationHandle): ProductSession {
    const session = this.sessions.get(conversation.id)
    if (!session || session.handle.nativeId !== conversation.nativeId || session.closed) {
      throw new Error('Gemini CLI conversation runtime is not available')
    }
    return session
  }

  private requireById(id: string): ProductSession {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Gemini CLI conversation runtime is not available')
    return session
  }

  private models(options: AcpSessionConfigOption[]): RuntimeComposerOptions['models'] {
    const model = options.find(option => option.id === 'model' || option.category === 'model')
    if (!model || !isSelectOption(model)) return []
    const values = model.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
    return values.map(value => ({
      id: value.value,
      label: value.name,
      description: value.description ?? '',
      isDefault: value.value === model.currentValue,
      defaultReasoningEffort: 'none' as ReasoningEffort,
      supportedReasoningEfforts: [] as ReasoningEffort[],
    }))
  }

  private async setModel(session: ProductSession, model: string): Promise<void> {
    const option = session.acp.configOptions.find(value => value.id === 'model' || value.category === 'model')
    if (!option || !isSelectOption(option)) throw new Error('当前 Gemini CLI ACP 未提供模型选择配置')
    const values = option.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
    const selected = values.find(value => value.value === model) ?? values.find(value => value.name === model)
    if (!selected) throw new Error(`当前 Gemini CLI ACP 不支持模型：${model}`)
    if (selected.value === option.currentValue) return
    await this.acp.setConfigOption(session.acp, option.id, selected.value)
  }
}

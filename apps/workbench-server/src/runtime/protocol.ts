import type { CodexEvent, CodexEventType } from '@codycodeagent/cody-web-core/conversation'

/** CodyWork product policy and metadata around the shared Codex runtime. */

export const WORKBENCH_RUNTIME_PROTOCOL_VERSION = '1.0'

export type RuntimeShellPolicy = 'disabled' | 'allowlist' | 'full'
export type RuntimeApprovalMode = 'runtime' | 'workbench' | 'none'
export type RuntimePermissionMode = 'read-only' | 'workspace-write' | 'yolo'
export type RuntimeCollaborationMode = 'default' | 'plan'
/** Delivery policy for a new composer message. `append` supplements the
 * currently running task and must be explicitly advertised by the Runtime. */
export type RuntimeSubmitMode = 'queue' | 'steer' | 'append'

export interface CodexRuntimeInfo {
  runtimeVersion: string
  protocolVersion: string
}

export interface RuntimeInstructionSource {
  kind: 'platform' | 'charter' | 'workspace' | 'repository' | 'demand' | 'knowledge' | 'skill'
  path?: string
  label: string
  sha256: string
  content: string
}

export interface InstructionBundle {
  systemInstructions: string
  sources: RuntimeInstructionSource[]
  skills: { name: string; path: string; sha256: string }[]
  sha256: string
}

export interface EffectivePolicy {
  /** Empty means file reads are unrestricted; write access is always governed separately. */
  readableRoots: string[]
  writableRoots: string[]
  deniedRoots: string[]
  shell: RuntimeShellPolicy
  approval: RuntimeApprovalMode
  hash: string
}

export interface RuntimeContext {
  workspacePath: string
  demandPath?: string
  instructionBundle: InstructionBundle
  effectivePolicy: EffectivePolicy
}

export interface WorkspaceCheckRequest {
  workspacePath: string
}

export interface WorkspaceCheckResult {
  status: 'ready' | 'empty' | 'unsupported' | 'error'
  present: string[]
  missing: string[]
  message: string
}

export interface WorkspaceInitializationRequest extends WorkspaceCheckRequest {
  instruction: string
  onEvent?: (event: RuntimeEvent) => void
}

export interface WorkspaceInitializationResult {
  status: 'initialized' | 'unsupported' | 'error'
  message: string
}

export interface ConversationHandle {
  id: string
  nativeId: string
  createdAt: string
}

export type RuntimeEventType = CodexEventType

export interface RuntimeEvent extends CodexEvent {
  conversationId: string
  timestamp: string
}

export interface CreateConversationRequest {
  conversationId?: string
  context: RuntimeContext
}

/** A lightweight native Codex thread record suitable for a picker. */
export interface NativeThreadSummary {
  nativeId: string
  preview: string
  cwd?: string
  createdAt?: string
  updatedAt?: string
  source?: string
}

export interface ListNativeThreadsRequest {
  context: RuntimeContext
}

export interface SendTurnRequest {
  /** Server-only lease check executed after queue wait, immediately before native start. */
  beforeStart?: () => void
  conversation: ConversationHandle
  prompt: string
  /** Server-resolved local image paths. The browser never supplies these. */
  localImages?: Array<{ path: string; id?: string; name?: string; mimeType?: string }>
  /** Stable product command id. This is an outbox identity, never a native Turn id. */
  clientCommandId?: string
  /** Turn-scoped source policy. It never mutates the shared conversation default. */
  executionProfile?: {
    permissionMode: RuntimePermissionMode
    /** One-shot background coordinators can suppress interactive approval
     * while retaining the selected native filesystem sandbox. */
    approvalPolicy?: 'never' | 'untrusted'
  }
  mode?: RuntimeSubmitMode
  settings?: {
    model?: string
    reasoningEffort?: ReasoningEffort
    /** 本轮 Codex 服务档位。null 清除线程上一次的覆盖。 */
    serviceTier?: 'fast' | null
    /** Turn-scoped collaboration mode. It is never mirrored into CodyWork storage. */
    collaborationMode?: RuntimeCollaborationMode
    /** Provider-native structured skill inputs; never concatenate these into user text. */
    skills?: Array<{ name: string; path: string }>
  }
  onEvent?: (event: RuntimeEvent) => void
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Provider-reported, non-sensitive model status used to help a user select a
 * model. All fields are optional because ACP does not standardize them. */
export interface RuntimeModelMetadata {
  /** Codex 模型目录声明支持 Fast。 */
  supportsFastMode?: boolean
  contextWindow?: number
  maxContextWindow?: number
  supportsMaxMode?: boolean
  /** A provider's current load percentage, sampled when composer options load. */
  loadPercent?: number
  weeklyQuota?: {
    applies: boolean
    isDepleted: boolean
    usedPercent?: number
    remainingPercent?: number
    /** Unix timestamp in seconds supplied by the provider. */
    resetTime?: number
  }
}

export interface RuntimeModelOption {
  id: string
  label: string
  description: string
  metadata?: RuntimeModelMetadata
  isDefault: boolean
  defaultReasoningEffort: ReasoningEffort
  supportedReasoningEfforts: ReasoningEffort[]
}

export type RuntimeSkillScope = 'user' | 'repo' | 'system' | 'admin'

/** Provider-authoritative Skill metadata. The path is the stable identity used
 * by every CodyWork surface and by native structured Turn inputs. */
export interface RuntimeSkillCatalogEntry {
  id: string
  name: string
  label: string
  description: string
  path: string
  scope: RuntimeSkillScope
  enabled: boolean
}

export interface RuntimeSkillCatalogRequest {
  workspacePath: string
  demandPath?: string
  forceReload?: boolean
}

export interface RuntimeComposerOptions {
  /** Stable provider identity used to keep the Composer honest when a
   * workspace contains conversations from more than one runtime. */
  provider: {
    type: string
    label: string
  }
  /** Explicitly advertised product affordances. A missing control is safer
   * than showing a Codex feature which the selected runtime cannot honor. */
  capabilities: {
    modelSelection: boolean
    reasoning: boolean
    structuredSkills: boolean
    imageInput: boolean
    nativeSessionList: boolean
    planMode: boolean
    steer: boolean
    /** Runtime accepts a supplemental prompt while its current task runs. */
    append: boolean
    questions: boolean
    aiCodeReports: boolean
  }
  /** Provider-authoritative model capabilities. UI controls must not invent
   * reasoning combinations that the selected model does not advertise. */
  models: RuntimeModelOption[]
  /** Provider-authoritative skills. `id` is the opaque value returned by the Composer. */
  skills: RuntimeSkillCatalogEntry[]
  collaborationModes: Array<{
    name: string
    mode: 'default' | 'plan'
    label: string
    model?: string
    reasoningEffort?: ReasoningEffort | ''
  }>
}

/** Product-facing Runtime extensions. Core carries this opaque capability
 * payload through its registry, while CodyWork decides how to render it. */
export interface CodyWorkRuntimeCapabilities {
  cache?: {
    kind: string
    label: string
    description: string
  }
}

export interface RuntimeDescriptorView {
  id: string
  label: string
  description?: string
  capabilities?: CodyWorkRuntimeCapabilities
}

export interface SendTurnResult {
  conversation: ConversationHandle
  finalText: string
  events: RuntimeEvent[]
}

export interface SubmitTurnResult {
  clientCommandId: string
  started: Promise<{ threadId: string; turnId: string }>
  completed: Promise<SendTurnResult>
}

export interface ReadConversationRequest {
  conversationId: string
  nativeId: string
  context: RuntimeContext
}

/** A Core-owned durable history snapshot and the realtime watermark that
 * bounds it. Products must apply only events newer than this watermark. */
export interface RuntimeConversationSnapshot {
  events: RuntimeEvent[]
  watermark: number
}

export interface RuntimeRateLimitWindow {
  usedPercent: number
  remainingPercent: number
  windowDurationMins: number | null
  resetsAtIso: string | null
}

export interface RuntimeRateLimitBucket {
  id: string
  name: string
  planType: string
  reachedType: string
  primary: RuntimeRateLimitWindow | null
  secondary: RuntimeRateLimitWindow | null
}

export interface RuntimeAccountRateLimits {
  buckets: RuntimeRateLimitBucket[]
  resetCreditsAvailable: number | null
}

/** CodyWork's product port to the shared Codex runtime. */
export interface CodyWorkRuntime {
  getInfo(): Promise<CodexRuntimeInfo>
  /** Performs a provider-owned connectivity probe when one is available. */
  checkConnection?(): Promise<CodexRuntimeInfo>
  checkWorkspace(request: WorkspaceCheckRequest): Promise<WorkspaceCheckResult>
  initializeWorkspace(request: WorkspaceInitializationRequest): Promise<WorkspaceInitializationResult>
  createConversation(request: CreateConversationRequest): Promise<ConversationHandle>
  /** Forks native history without sharing the source thread's live Turn. */
  forkConversation?(request: CreateConversationRequest & { source: ConversationHandle }): Promise<ConversationHandle>
  /** Renames the native Codex Thread owned by this conversation. */
  renameConversation(conversation: ConversationHandle, title: string): Promise<void>
  /** Accepts an outbox command immediately; Core owns queueing and native Turn binding. */
  submitTurn(request: SendTurnRequest): SubmitTurnResult
  sendTurn(request: SendTurnRequest): Promise<SendTurnResult>
  interrupt(conversation: ConversationHandle): Promise<{ supported: boolean }>
  /** Releases a short-lived product binding without stopping the shared App Server owner. */
  releaseConversation?(conversation: ConversationHandle): void
  close(): Promise<void>
  /** Bounded runtime diagnostics suitable for an authenticated product surface. */
  diagnostics?(): unknown
  /** Most recent classified, redacted Runtime failure snapshot. */
  failureReport?(): unknown
  resumeConversation(request: CreateConversationRequest & { nativeId: string }): Promise<ConversationHandle>
  /** Lists resumable native Codex threads without attaching one to a Demand. */
  listNativeThreads(request: ListNativeThreadsRequest): Promise<NativeThreadSummary[]>
  /** Discover runtime-supported Composer options without making the UI guess a protocol version. */
  getComposerOptions(context: RuntimeContext): Promise<RuntimeComposerOptions>
  /** The single provider-authoritative Skill catalog used by management,
   * quick actions and the Composer. */
  listSkillCatalog(request: RuntimeSkillCatalogRequest): Promise<RuntimeSkillCatalogEntry[]>
  /** Resolve opaque Composer skill ids to native structured inputs. */
  resolveSkills(context: RuntimeContext, skillIds: string[]): Promise<Array<{ name: string; path: string }>>
  /** Reads a Core-owned durable snapshot. CodyWork deliberately does not
   * mirror conversation history in SQLite or maintain its own cursor. */
  readConversationSnapshot(request: ReadConversationRequest): Promise<RuntimeConversationSnapshot>
  /** Authoritative owner-process state. Products may guard actions with this
   * snapshot but must never persist or independently advance it. */
  sessionSnapshot?(conversation: ConversationHandle): import('@codycodeagent/cody-web-core/session').CodexSessionSnapshot | null
  /** One product stream per attached conversation. Submission callbacks are
   * not a second broadcast channel. */
  subscribeConversation?(conversation: ConversationHandle, listener: (event: RuntimeEvent) => void): () => void
  /** Refreshes an attached conversation's Demand-scoped execution context. */
  updateContext(conversation: ConversationHandle, context: RuntimeContext): Promise<void>
  setPermission(conversation: ConversationHandle, mode: RuntimePermissionMode): Promise<void>
  /** Optional Core capabilities keep alternative/test runtimes source-compatible. */
  compactConversation?(conversation: ConversationHandle): Promise<void>
  reloadMcpServers?(): Promise<void>
  readAccountRateLimits?(): Promise<RuntimeAccountRateLimits>
  respondApproval(conversation: ConversationHandle, approvalId: string, outcome: 'allowed-once' | 'rejected'): Promise<void>
  respondQuestion(conversation: ConversationHandle, requestId: string, answer: unknown): Promise<void>
}

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { AcpxSession, AcpxSessionHost, AcpPermissionOption, AcpSessionUpdate } from '@codycodeagent/cody-web-core/acp'
import { nowIso } from '../db/index.js'
import type { ConversationHandle, RuntimeContext, RuntimeEvent, RuntimePermissionMode, SendTurnRequest } from './protocol.js'

type PendingApproval = { options: AcpPermissionOption[]; resolve: (optionId: string | null) => void }

export type AcpActiveTurn = {
  id: string
  profile: SendTurnRequest['executionProfile']
  permissionMode: RuntimePermissionMode
  cancelRequested: boolean
  forced: boolean
  interrupted: PromiseWithResolvers<null>
}

export type AcpProductSession = {
  handle: ConversationHandle
  context: RuntimeContext
  mode: RuntimePermissionMode
  acp: AcpxSession
  listeners: Set<(event: RuntimeEvent) => void>
  events: RuntimeEvent[]
  watermark: number
  approvals: Map<string, PendingApproval>
  running: Promise<unknown> | null
  queued?: Promise<unknown>
  activeTurn?: AcpActiveTurn
  closed: boolean
}

export function executionCwd(context: RuntimeContext): string {
  return realpathSync.native(context.demandPath ?? context.workspacePath)
}

export function createAcpProductSession(id: string, context: RuntimeContext, acp: AcpxSession): AcpProductSession {
  const mode = context.effectivePolicy.approval === 'none'
    ? 'yolo'
    : context.effectivePolicy.writableRoots.length ? 'workspace-write' : 'read-only'
  return {
    handle: { id, nativeId: acp.sessionId, createdAt: nowIso() },
    context,
    mode,
    acp,
    listeners: new Set(),
    events: [],
    watermark: 0,
    approvals: new Map(),
    running: null,
    closed: false,
  }
}

export function subscribeAcpEvents(session: AcpProductSession, listener: (event: RuntimeEvent) => void): () => void {
  session.listeners.add(listener)
  return () => session.listeners.delete(listener)
}

export function emitAcpEvent(
  session: AcpProductSession,
  type: RuntimeEvent['type'],
  data: RuntimeEvent['data'] = {},
  turnId?: string,
  itemId?: string,
): RuntimeEvent {
  const atIso = nowIso()
  const event: RuntimeEvent = {
    id: randomUUID(),
    type,
    threadId: session.handle.nativeId,
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
    data,
    conversationId: session.handle.id,
    timestamp: atIso,
    atIso,
  }
  session.events.push(event)
  session.watermark++
  for (const listener of session.listeners) listener(event)
  return event
}

function textContent(update: AcpSessionUpdate): string {
  if (!('content' in update) || !update.content || Array.isArray(update.content) || update.content.type !== 'text') return ''
  return update.content.text
}

/** Recovered messages have no reliable turn timing or live tool state. */
export function restoreAcpMessages(
  session: AcpProductSession,
  updates: readonly AcpSessionUpdate[],
  projectUserMessage: (text: string) => RuntimeEvent['data'],
): void {
  let role: 'user.completed' | 'assistant.completed' | undefined
  let chunks: string[] = []
  let index = 0
  const flush = () => {
    if (role && chunks.length) {
      const text = chunks.join('')
      emitAcpEvent(session, role, role === 'user.completed' ? projectUserMessage(text) : { text }, undefined,
        `acp-history:${session.handle.nativeId}:${index++}`)
    }
    chunks = []
  }
  for (const update of updates) {
    const next = update.sessionUpdate === 'user_message_chunk' ? 'user.completed'
      : update.sessionUpdate === 'agent_message_chunk' ? 'assistant.completed' : undefined
    if (next !== role) flush()
    role = next
    if (role) {
      const text = textContent(update)
      if (text) chunks.push(text)
    }
  }
  flush()
}

export function emitAcpUpdate(session: AcpProductSession, update: AcpSessionUpdate, generatingLabel: string): void {
  const turn = session.activeTurn
  if (!turn || turn.forced) return
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      emitAcpEvent(session, 'turn.activity', { label: generatingLabel, details: ['正在接收模型输出'] }, turn.id)
      emitAcpEvent(session, 'assistant.delta', { text: textContent(update) }, turn.id, `assistant:${turn.id}`)
      break
    case 'agent_thought_chunk':
      emitAcpEvent(session, 'reasoning.delta', { text: textContent(update) }, turn.id, `reasoning:${turn.id}`)
      break
    case 'tool_call':
      emitAcpEvent(session, 'tool.started', { ...update }, turn.id)
      break
    case 'tool_call_update':
      emitAcpEvent(session, update.status === 'completed' ? 'tool.completed' : 'tool.updated', { ...update }, turn.id)
      break
  }
}

export async function requestAcpPermission(
  session: AcpProductSession,
  mode: RuntimePermissionMode,
  options: AcpPermissionOption[],
  toolCall: unknown,
): Promise<string | null> {
  if (session.closed || session.activeTurn?.forced) return null
  const profile = session.activeTurn?.profile
  if (profile?.approvalPolicy === 'never' && profile.permissionMode === 'read-only') {
    return options.find(option => option.kind === 'reject_once')?.optionId ?? null
  }
  if (mode === 'yolo') return options.find(option => option.kind === 'allow_once' || option.kind === 'allow_always')?.optionId ?? null
  if (mode === 'read-only') return options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always')?.optionId ?? null

  const approvalId = randomUUID()
  const selection = Promise.withResolvers<string | null>()
  session.approvals.set(approvalId, { options, resolve: selection.resolve })
  emitAcpEvent(session, 'approval.requested', { approvalId, toolCall, options }, session.activeTurn?.id)
  return selection.promise
}

export function resolveAcpApproval(
  session: AcpProductSession,
  approvalId: string,
  outcome: 'allowed-once' | 'rejected',
  missingApprovalMessage: string,
): void {
  const pending = session.approvals.get(approvalId)
  if (!pending) throw new Error(missingApprovalMessage)
  const selected = pending.options.find(option => outcome === 'allowed-once' ? option.kind === 'allow_once' : option.kind.startsWith('reject'))
  // Update the browser before the native request resumes.
  session.approvals.delete(approvalId)
  emitAcpEvent(session, 'approval.resolved', {
    approvalId,
    outcome,
    nativeOutcome: selected ? 'selected' : 'cancelled',
    ...(selected ? { optionId: selected.optionId } : {}),
  }, session.activeTurn?.id)
  pending.resolve(selected?.optionId ?? null)
}

export async function closeAcpSession(host: AcpxSessionHost, session: AcpProductSession): Promise<void> {
  if (session.closed) return
  session.closed = true
  for (const approval of session.approvals.values()) approval.resolve(null)
  session.approvals.clear()
  await host.close(session.acp)
}

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { AcpxSessionHost } from '@codycodeagent/cody-web-core/acp'
import { closeAcpSession, emitAcpEvent, subscribeAcpEvents, type AcpActiveTurn, type AcpProductSession } from './acpConversation.js'
import type { RuntimeEvent, SendTurnRequest, SendTurnResult, SubmitTurnResult } from './protocol.js'

const CANCEL_NOTIFICATION_TIMEOUT_MS = 750
const CANCEL_SETTLEMENT_TIMEOUT_MS = 1_500
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export type PreparedAcpPrompt = {
  text: string
  skills?: NonNullable<SendTurnRequest['settings']>['skills']
  onCompleted?: () => void
}

type AcpTurnOptions = {
  preparingLabel: string
  prepare: (request: SendTurnRequest) => Promise<PreparedAcpPrompt>
  presentFailure: (error: unknown) => { message: string; code?: string }
}

export function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    const settle = () => { clearTimeout(timer); resolve(true) }
    void promise.then(settle, settle)
  })
}

/** Serialize configuration and prompt dispatch on a single native session. */
export function submitAcpTurn(
  host: AcpxSessionHost,
  session: AcpProductSession,
  request: SendTurnRequest,
  options: AcpTurnOptions,
): SubmitTurnResult {
  const clientCommandId = request.clientCommandId ?? randomUUID()
  const imagePaths = request.localImages?.map(image => image.path) ?? []
  const userMessage = { text: request.prompt, ...(imagePaths.length ? { images: imagePaths } : {}) }
  const queuedEvent = emitAcpEvent(session, 'command.queued', { clientCommandId, ...userMessage }, undefined, clientCommandId)
  const events = [queuedEvent]
  request.onEvent?.(queuedEvent)
  const admission = Promise.withResolvers<{ threadId: string; turnId: string }>()
  const previous = session.queued ?? Promise.resolve()
  const completed = previous.catch(() => undefined).then(async () => {
    if (session.closed) {
      const error = 'ACP 会话已关闭，请重新发送'
      const event = emitAcpEvent(session, 'command.failed', { error, clientCommandId }, undefined, clientCommandId)
      request.onEvent?.(event)
      throw new Error(error)
    }
    const stop = subscribeAcpEvents(session, event => {
      if (event.turnId !== clientCommandId) return
      events.push(event)
      request.onEvent?.(event)
    })
    const running = runAcpTurn(host, session, request, userMessage, clientCommandId, events, options, () => {
      admission.resolve({ threadId: session.handle.nativeId, turnId: clientCommandId })
    })
    session.running = running
    try {
      const result = await running
      admission.reject(new Error('ACP 提示词提交前已结束'))
      return result
    } finally {
      session.running = null
      stop()
    }
  })
  const queued = completed.finally(() => {
    if (session.queued === queued) session.queued = undefined
  })
  session.queued = queued
  void queued.catch(admission.reject)
  void admission.promise.catch(() => undefined)
  return { clientCommandId, started: admission.promise, completed }
}

async function runAcpTurn(
  host: AcpxSessionHost,
  session: AcpProductSession,
  request: SendTurnRequest,
  userMessage: { text: string; images?: string[] },
  id: string,
  events: RuntimeEvent[],
  options: AcpTurnOptions,
  onStarted: () => void,
): Promise<SendTurnResult> {
  const turn: AcpActiveTurn = {
    id,
    profile: request.executionProfile,
    permissionMode: request.executionProfile?.permissionMode ?? session.mode,
    cancelRequested: false,
    forced: false,
    interrupted: Promise.withResolvers<null>(),
  }
  session.activeTurn = turn
  let started = false
  const finalText = () => events.filter(event => event.type === 'assistant.delta').map(event => String(event.data.text ?? '')).join('')
  const result = (): SendTurnResult => ({ conversation: session.handle, finalText: finalText(), events: [...events] })
  try {
    const prepared = await options.prepare(request)
    if (turn.forced) return result()
    const images = (request.localImages ?? []).map(image => ({
      type: 'image' as const,
      data: readFileSync(image.path).toString('base64'),
      mimeType: image.mimeType ?? IMAGE_MIME_BY_EXTENSION[extname(image.path).toLowerCase()] ?? 'image/jpeg',
    }))
    const prompt = host.prompt(session.acp, [{ type: 'text', text: prepared.text }, ...images], {
      requestId: id,
      beforeStart: () => {
        if (session.closed) throw new Error('ACP 会话已关闭')
        if (turn.cancelRequested) throw new Error('ACP 提示词发送前已取消')
        request.beforeStart?.()
      },
      onStarted: () => {
        if (turn.forced) return
        started = true
        emitAcpEvent(session, 'command.bound', { clientCommandId: id, nativeTurnId: id }, id, id)
        emitAcpEvent(session, 'turn.started', {}, id)
        emitAcpEvent(session, 'turn.activity', { label: options.preparingLabel, details: ['已建立 ACP 会话', '正在提交提示词'] }, id)
        emitAcpEvent(session, 'user.completed', { ...userMessage, ...(prepared.skills ? { skills: prepared.skills } : {}) }, id, id)
        onStarted()
      },
    })
    const response = await Promise.race([prompt, turn.interrupted.promise])
    if (!response || turn.forced) return result()
    if (response.stopReason === 'end_turn' && !session.closed) prepared.onCompleted?.()
    const text = finalText()
    if (text) emitAcpEvent(session, 'assistant.completed', { text }, id, `assistant:${id}`)
    emitAcpEvent(session, response.stopReason === 'cancelled' ? 'turn.interrupted' : 'turn.completed', { stopReason: response.stopReason }, id)
    return { conversation: session.handle, finalText: text, events: [...events] }
  } catch (error) {
    // Transport shutdown may reject the prompt after a forced stop.
    if (turn.forced) return result()
    if (turn.cancelRequested && !started) {
      emitAcpEvent(session, 'turn.interrupted', { stopReason: 'cancelled' }, id)
      return result()
    }
    const failure = options.presentFailure(error)
    const eventData = { error: failure.message, ...(failure.code ? { code: failure.code } : {}) }
    if (!started) emitAcpEvent(session, 'command.failed', eventData, id, id)
    emitAcpEvent(session, 'turn.failed', { ...eventData, retainOutboxForRetry: true }, id)
    throw new Error(failure.message)
  } finally {
    session.activeTurn = undefined
  }
}

export async function interruptAcpTurn(
  host: AcpxSessionHost,
  session: AcpProductSession,
  release: () => void,
): Promise<{ supported: boolean }> {
  const { activeTurn: turn, running } = session
  if (!turn || !running || turn.forced) return { supported: true }

  turn.cancelRequested = true
  // A rejected cancel notification differs from a delivered cancel whose Turn stays open.
  let delivered = false
  await settlesWithin(host.cancel(session.acp).then(() => { delivered = true }), CANCEL_NOTIFICATION_TIMEOUT_MS)
  const settled = delivered && await settlesWithin(running, CANCEL_SETTLEMENT_TIMEOUT_MS)
  if (!settled && session.activeTurn === turn && !turn.forced) {
    turn.forced = true
    turn.interrupted.resolve(null)
    emitAcpEvent(session, 'turn.interrupted', {
      stopReason: 'cancelled',
      cause: delivered ? 'cancel_timeout' : 'cancel_transport_unavailable',
    }, turn.id)
    release()
    void closeAcpSession(host, session).catch(() => undefined)
  }
  return { supported: true }
}

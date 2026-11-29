import type { Plugin } from '@opencode/plugin'
import type { SessionNoticeTarget, SessionNotifier } from '../adapters/types.ts'
import { buildExitNotice, exitNoticeData, type ExitNoticeData } from '../plugin/pty/exit-notice.ts'
import { logPtyEvent, type PtyLogger } from '../plugin/pty/plugin-log.ts'
import type { PTYSession } from '../plugin/pty/types.ts'

/**
 * The subset of opencode v2's plugin `session` domain we use to wake a session.
 *
 * `wait` is the other half of a reliable delivery. A notice sent while the
 * parent session is still running lands in the host's inbox *before* the last
 * idle marker; when the turn ends the host marks the item `stranded` and the
 * model never sees it. Waiting for idle first puts the prompt after that
 * marker, so `delivery: 'steer'` + `resume` actually starts a new turn.
 *
 * Kept optional so a host that only exposes `prompt` still gets the notice -
 * late and possibly stranded, which is the old behaviour rather than no
 * notification at all.
 */
export type V2SessionPrompt = Pick<Plugin.Context['session'], 'prompt'> &
  Partial<Pick<Plugin.Context['session'], 'wait'>>

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function'
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return typeof value
  return value.constructor?.name ?? 'object'
}

/**
 * How long to let a running turn finish before delivering anyway.
 *
 * `wait()` resolves when the session is idle. A bound is needed because a turn
 * can be stalled (a permission prompt, a long tool call, a dead agent): a
 * notification must not hang forever behind one. Delivering after the timeout
 * can still strand the item, but a late notice beats no notice at all.
 */
const IDLE_WAIT_TIMEOUT_MS = 30_000

/**
 * Wakes sessions through opencode v2's plugin context.
 *
 * A notice is admitted as a user prompt with a deterministic message id
 * (`msg_pty_<id>_<kind>`), so `admission.reconcile` makes repeated deliveries
 * idempotent (e.g. when a kill races the process exit, or when a restart is
 * announced twice). Delivery is explicit: `steer` puts the notice into the
 * running turn, `resume` starts a new turn when the session is idle, and
 * `wait()` first lets a running turn end so the prompt lands after its last
 * idle marker rather than stranded in the inbox. opencode resolves the run
 * with the session's *current* model — so the user's model selection is
 * preserved without the explicit model lookup the V1 notifier needs
 * (`session/runner/model.ts` has no `agent.model` fallback like the V1
 * `setAgentModel` chain did).
 *
 * Every outcome is logged (see `plugin-log.ts`): a wake-up that never arrives
 * must not be indistinguishable from "the model decided not to respond". A host
 * that returns a lazy (Effect-style) value instead of a promise is reported as a
 * delivery failure rather than silently awaited away.
 */
export class V2SessionNotifier implements SessionNotifier {
  constructor(
    private readonly session: V2SessionPrompt,
    private readonly log: PtyLogger = logPtyEvent,
    /** Injectable for tests; the production value is 30 s. */
    private readonly idleWaitTimeoutMs: number = IDLE_WAIT_TIMEOUT_MS
  ) {}

  /** Compatibility for an in-process caller that still holds a live session. */
  async sendExitNotification(session: PTYSession, exitCode: number): Promise<void> {
    await this.sendExitNotice(exitNoticeData(session, exitCode))
  }

  async sendExitNotice(data: ExitNoticeData): Promise<void> {
    if (!data.parentSessionId) {
      this.log('warn', `no parent session to notify for ${data.id}`)
      return
    }
    await this.sendNotice(
      {
        id: data.id,
        parentSessionId: data.parentSessionId,
        ...(data.parentAgent ? { parentAgent: data.parentAgent } : {}),
      },
      buildExitNotice(data),
      'exited'
    )
  }

  /**
   * Let a running turn finish before the prompt is enqueued.
   *
   * Without this, an exit that races the tail of a turn leaves the notice in
   * the inbox marked `stranded` (created before the last idle marker), which
   * is exactly the grey "typed but never reached the model" line in the TUI.
   * A host without `wait`, a rejection or a timeout is not fatal: deliver
   * anyway, which restores the old best-effort behaviour.
   */
  private async waitForIdle(sessionID: string): Promise<void> {
    const wait = this.session.wait
    if (typeof wait !== 'function') return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        wait({ sessionID }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('idle wait timed out')), this.idleWaitTimeoutMs)
        }),
      ])
    } catch (error) {
      this.log(
        'warn',
        `did not reach idle before delivering a notification for ${sessionID}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async sendNotice(target: SessionNoticeTarget, text: string, kind: string): Promise<void> {
    if (!target.parentSessionId) {
      this.log('warn', `cannot notify: session ${target.id} has no parent session`)
      return
    }

    // Hosts validate a supplied prompt id against the message-id brand, which
    // requires this prefix; without it the prompt is rejected with a schema
    // error and the wake-up silently never happens.
    const messageId = `msg_pty_${target.id}_${kind}`

    // A prompt sent while the parent is still running lands in the inbox
    // BEFORE the last idle marker. The host then marks it `stranded` when the
    // turn ends and the model never sees it. Waiting for idle first puts the
    // prompt after that marker, so the host's wake starts a new turn.
    await this.waitForIdle(target.parentSessionId)

    try {
      const result: unknown = this.session.prompt({
        sessionID: target.parentSessionId,
        id: messageId,
        text,
        delivery: 'steer',
        resume: true,
      })

      if (!isPromiseLike(result)) {
        this.log(
          'error',
          `${kind} notification for ${target.id} was not delivered: prompt() returned a non-promise value`,
          { returned: describe(result), sessionID: target.parentSessionId }
        )
        return
      }

      await result
      this.log('info', `${kind} notification delivered for ${target.id}`, {
        sessionID: target.parentSessionId,
        messageID: messageId,
      })
      return
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)

      // A host that dislikes our id should still get the notification: retry
      // once without an id and let it mint one.
      if (/msg_|schema/i.test(reason)) {
        this.log(
          'warn',
          `${kind} notification for ${target.id} rejected (${reason}); retrying without a message id`
        )

        try {
          const retry: unknown = this.session.prompt({
            sessionID: target.parentSessionId,
            text,
            delivery: 'steer',
            resume: true,
          })
          if (!isPromiseLike(retry)) {
            this.log(
              'error',
              `${kind} notification for ${target.id} was not delivered: prompt() returned a non-promise value`,
              { returned: describe(retry), sessionID: target.parentSessionId }
            )
            return
          }
          await retry
          this.log('info', `${kind} notification delivered for ${target.id}`, {
            sessionID: target.parentSessionId,
            messageID: null,
          })
          return
        } catch (retryError) {
          this.log('error', `failed to deliver ${kind} notification for ${target.id}`, retryError)
          return
        }
      }

      this.log('error', `failed to deliver ${kind} notification for ${target.id}`, error)
    }
  }
}

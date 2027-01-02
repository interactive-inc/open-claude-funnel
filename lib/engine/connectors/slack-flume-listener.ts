import { FlumeSlackSource } from "@interactive-inc/flume/slack"
import type { FlumeSlackEvent, FlumeRuntimeDeps } from "@interactive-inc/flume"
import { z } from "zod"
import type { NotifyFn } from "@/engine/connectors/connector-listener"
import { errorMessageOf } from "@/engine/error/error-message-of"
import { FunnelAuthFailedError } from "@/engine/error/funnel-error"
import { FunnelHttpClient } from "@/engine/http/http-client"
import { NodeFunnelHttpClient } from "@/engine/http/node-http-client"
import {
  FunnelSlackEventProcessor,
  type SlackRawEvent,
} from "@/engine/connectors/slack-event-processor"
import { resolveConnectorToken } from "@/engine/connectors/resolve-connector-token"
import { flumeLogHandler, resolveFlumeDeps } from "@/engine/connectors/flume-deps"
import { FunnelFlumeSourceListener } from "@/engine/connectors/flume-source-listener"
import { listenerSignal } from "@/engine/connectors/listener-signal"
import type { FunnelLogger } from "@/engine/logger/logger"
import type { ConnectorDiagnosticLog } from "@/engine/diagnostic-log/diagnostic-log"
import type { SlackConnectorConfig } from "@/engine/connectors/slack-connector-schema"
import { invokeCallback } from "@/invoke-callback"

/**
 * Optional host hook: inspect the raw Slack event after envelope unwrap and
 * before the funnel processor runs. Return the event (possibly transformed)
 * to keep processing, or `null` to drop it with a `skip:preprocess` row in
 * the diagnostic log. The funnel does not assume any specific transform —
 * stripping images, neutralizing channel-tag injection, redacting PII, etc.
 * are all valid uses.
 */
export type SlackPreprocessEvent = (
  event: SlackRawEvent,
) => SlackRawEvent | null | Promise<SlackRawEvent | null>

/**
 * Optional host hook for Slack interactivity (`block_actions`,
 * `view_submission`, `view_closed`, `message_action`, `shortcut`) delivered
 * via Socket Mode under the `interactive` envelope type. Funnel auto-acks
 * the envelope for the host (flume's socket layer sends `{envelope_id}` back
 * regardless of payload), so the host can take its time responding via the
 * Slack web API (`views.open`, `chat.update`, …). Returning is enough — the
 * return value is unused. Thrown errors land in the funnel logger and the
 * connector's diagnostic log but never bubble up to flume's queue.
 *
 * Payload shape is intentionally `Record<string, unknown>` because Slack's
 * interactive payload is a wide discriminated union (`type: "block_actions" |
 * "view_submission" | "view_closed" | "message_action" | "shortcut"`) whose
 * narrowest accurate type would couple funnel to Slack's API revisions.
 * Hosts that need a typed payload should parse it with their own zod schema
 * scoped to the interaction types they care about.
 */
export type SlackInteractiveHandler = (payload: Record<string, unknown>) => void | Promise<void>

type Deps = {
  config: SlackConnectorConfig
  channelId?: string
  env?: NodeJS.ProcessEnv
  logger?: FunnelLogger
  diagnosticLog?: ConnectorDiagnosticLog
  flumeDeps?: Partial<FlumeRuntimeDeps>
  /** HTTP client for `auth.test` and `reactions.add`. Defaults to NodeFunnelHttpClient. */
  http?: FunnelHttpClient
  /** Shutdown signal forwarded to the underlying Flume. */
  signal?: AbortSignal
  /** See `SlackPreprocessEvent`. Default: identity (no preprocessing). */
  preprocessEvent?: SlackPreprocessEvent
  /** See `SlackInteractiveHandler`. Default: drop interactive envelopes silently. */
  onInteractive?: SlackInteractiveHandler
}

const authTestResponseSchema = z.object({
  ok: z.boolean(),
  user_id: z.string().optional(),
  bot_id: z.string().optional(),
  error: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .optional()
    .catch(undefined),
})

const AUTH_TEST_URL = "https://slack.com/api/auth.test"

type ReactionTarget = { channel: string; timestamp: string }

/**
 * Slack listener backed by `@interactive-inc/flume`'s `FlumeSlackSource` (raw
 * Socket Mode WebSocket + Zod). The processor layer
 * (`FunnelSlackEventProcessor`) is the application layer — self-skip, mention
 * detection, dedup, minify. Self-detection needs `auth.test` to learn the
 * bot's own user/bot id, which the listener calls once at start using the
 * bot token. Flume delivers the events API envelope and nothing else; Bolt's
 * `app.action` / `app.command` / `preprocessEvent` hooks have no equivalent
 * here and must be re-implemented against Slack's HTTP endpoints if needed.
 */
export class FunnelFlumeSlackListener extends FunnelFlumeSourceListener {
  private readonly config: SlackConnectorConfig
  private readonly env: NodeJS.ProcessEnv
  private readonly flumeDeps: Partial<FlumeRuntimeDeps>
  private readonly http: FunnelHttpClient
  private readonly signal: AbortSignal | undefined
  private readonly preprocessEvent: SlackPreprocessEvent | undefined
  private readonly onInteractive: SlackInteractiveHandler | undefined
  private processor: FunnelSlackEventProcessor | null = null
  private botToken = ""
  private lifecycleController: AbortController | null = null

  constructor(deps: Deps) {
    super({
      type: "slack",
      connectorId: deps.config.id,
      channelId: deps.channelId ?? null,
      logger: deps.logger,
      diagnosticLog: deps.diagnosticLog,
    })
    this.config = deps.config
    this.env = deps.env ?? process.env
    this.flumeDeps = deps.flumeDeps ?? {}
    this.http = deps.http ?? new NodeFunnelHttpClient()
    this.signal = deps.signal
    this.preprocessEvent = deps.preprocessEvent
    this.onInteractive = deps.onInteractive
  }

  async start(notify: NotifyFn, signal?: AbortSignal): Promise<void> {
    if (this.lifecycleController) throw new Error("Slack listener is already starting or running")
    const controller = new AbortController()
    this.lifecycleController = controller
    const startupSignal = listenerSignal(controller.signal, listenerSignal(this.signal, signal))
    try {
      await this.startScope(notify, startupSignal)
      startupSignal?.throwIfAborted()
    } catch (error) {
      controller.abort()
      if (this.lifecycleController === controller) {
        try {
          await super.stop()
        } catch (cleanupError) {
          invokeCallback(() =>
            this.logger?.error("slack startup cleanup failed", {
              error: errorMessageOf(cleanupError),
            }),
          )
        } finally {
          if (this.lifecycleController === controller) {
            this.lifecycleController = null
            this.processor = null
          }
        }
      }
      throw error
    }
  }

  override async stop(): Promise<void> {
    const controller = this.lifecycleController
    controller?.abort()
    try {
      await super.stop()
    } finally {
      if (this.lifecycleController === controller) {
        this.lifecycleController = null
        this.processor = null
      }
    }
  }

  private async startScope(notify: NotifyFn, startupSignal?: AbortSignal): Promise<void> {
    startupSignal?.throwIfAborted()
    this.diagnostics.recordConnection("started", "")

    let appToken: string
    let botToken: string

    try {
      appToken = resolveConnectorToken({
        literal: this.config.appToken,
        envVar: this.config.appTokenEnv,
        env: this.env,
        label: `${this.config.name}.appToken`,
      })

      botToken = resolveConnectorToken({
        literal: this.config.botToken,
        envVar: this.config.botTokenEnv,
        env: this.env,
        label: `${this.config.name}.botToken`,
      })
    } catch (error) {
      this.diagnostics.recordConnection("auth-failed", errorMessageOf(error))
      throw error
    }

    this.botToken = botToken

    // Self-detection: call auth.test with the bot token to learn the bot's own
    // user/bot id, which the processor uses to drop self-authored events. A
    // bad/expired token surfaces here before the socket opens — the most
    // common "no events ever arrive" cause.
    const auth = await this.callAuthTest(startupSignal)
    startupSignal?.throwIfAborted()

    if (!auth.ok) {
      const detail = auth.error ?? "auth.test returned ok=false"
      this.diagnostics.recordConnection("auth-failed", detail)
      throw new FunnelAuthFailedError(this.config.name, detail)
    }

    const ownBotUserId = auth.user_id?.trim()
    if (!ownBotUserId) throw new Error("Invalid Slack auth.test response")

    this.processor = new FunnelSlackEventProcessor({
      ownBotUserId,
      ownBotId: auth.bot_id?.trim() ?? "",
      minify: this.config.minify,
    })

    // In Flume 0.9 the source ctor takes only protocol-specific options;
    // cross-cutting concerns (onEvent / onLog / onStatus / reconnect / deps)
    // belong to the Flume that owns the source. We assemble that Flume via
    // runStart so handleStatus stays wired in the base class.
    const source = new FlumeSlackSource({
      appToken,
      botToken: this.botToken,
    })

    await this.runStart({
      sources: [source],
      onLog: flumeLogHandler(this.logger),
      deps: resolveFlumeDeps(this.flumeDeps),
      signal: startupSignal,
      onEvent: (event) => {
        if (startupSignal?.aborted || event.source !== "slack") return Promise.resolve()
        // Return the handleEvent promise so flume's serial queue waits for
        // notify() to land before processing the next event — guarantees
        // broadcaster offset order matches Slack's event-receive order.
        return this.handleEvent(event, notify, startupSignal)
      },
    })
  }

  protected override onStop(): void {
    this.processor = null
  }

  private async handleInteractive(payload: Record<string, unknown>): Promise<void> {
    const eventId = crypto.randomUUID()
    const rawJson = JSON.stringify(payload)
    this.diagnostics.recordRaw(eventId, rawJson)

    if (!this.onInteractive) {
      // No host hook means the consumer does not care about interactivity.
      // Record an audit row so a forgotten hook is visible in diagnostics
      // (`outcome === "skip:no-interactive-handler"`) rather than appearing
      // as silent data loss when users start clicking buttons.
      this.diagnostics.recordProcessed(eventId, "skip:no-interactive-handler", "")
      return
    }

    // The interactive payload's `type` field discriminates block_actions /
    // view_submission / etc.; surface it as the outcome so diagnostics can
    // distinguish handled action types at a glance without payload decoding.
    const subtype = typeof payload.type === "string" ? payload.type : "unknown"

    try {
      await this.onInteractive(payload)
      this.diagnostics.recordProcessed(eventId, `interactive:${subtype}`, "")
    } catch (error) {
      // Host hook errors must not break flume's serial queue — record and log
      // so the user-facing approval flow's failure is auditable, then return.
      const message = errorMessageOf(error)
      this.diagnostics.recordProcessed(eventId, `interactive-error:${subtype}`, message)
      this.logger?.error(`slack interactive handler error (${subtype})`, { error: message })
    }
  }

  private async callAuthTest(signal?: AbortSignal) {
    let text: string
    let status: number

    try {
      const res = await this.http.fetch({
        method: "POST",
        url: AUTH_TEST_URL,
        signal,
        headers: {
          Authorization: `Bearer ${this.botToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      })
      status = res.status
      if (!res.ok && status !== 401 && status !== 403)
        throw new Error(`Slack auth.test HTTP ${status}`)
      text = await res.text()
    } catch (error) {
      // A transport failure says nothing about whether the credential is
      // valid. Keep auth-failed for an actual auth.test rejection so doctor
      // does not tell operators to rotate a healthy token after a transient
      // network outage.
      this.diagnostics.recordConnection("error", errorMessageOf(error))
      throw error
    }

    const parsed = authTestResponseSchema.safeParse(safeJsonParse(text))

    if (status === 401 || status === 403)
      return {
        ok: false as const,
        error: (parsed.success && parsed.data.error) || `HTTP ${status}`,
      }
    if (!parsed.success) {
      throw new Error("Invalid Slack auth.test response")
    }

    if (
      !parsed.data.ok &&
      ![
        "invalid_auth",
        "not_authed",
        "account_inactive",
        "token_revoked",
        "token_expired",
        "missing_scope",
        "not_allowed_token_type",
      ].includes(parsed.data.error ?? "")
    ) {
      throw new Error(`Slack auth.test failed: ${parsed.data.error ?? "unknown error"}`)
    }
    return parsed.data
  }

  private async handleEvent(
    event: FlumeSlackEvent,
    notify: NotifyFn,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || !this.processor) return

    // Slack Socket Mode multiplexes envelope types over the same WebSocket;
    // flume forwards every type with `event.type` set to the envelope kind.
    // `interactive` (block_actions / view_submission / view_closed /
    // message_action / shortcut) bypasses the events_api processor and goes
    // straight to the host hook so consumers can run an approval flow without
    // standing up a parallel Bolt app. Flume's socket layer already acked
    // the envelope (sends `{envelope_id}` back regardless of payload), so the
    // host can take its time and respond via the Slack web API.
    if (event.type === "interactive") {
      await this.handleInteractive(event.data)
      return
    }

    if (event.type !== "events_api") return

    // Flume's Slack source delivers the envelope's `payload` as `event.data`.
    // The events_api envelope nests the actual event under `payload.event`, so
    // we unwrap once more to reach the raw Slack event the processor expects.
    const rawEvent = event.data.event

    if (!isSlackRawEvent(rawEvent)) {
      // Record the envelope so an unexpected payload shape leaves a trail —
      // otherwise a Slack-side envelope change produces zero diagnostic signal.
      const skipId = crypto.randomUUID()
      this.diagnostics.recordRaw(skipId, JSON.stringify(event.data))
      this.diagnostics.recordProcessed(skipId, "skip:non-object-event", "")
      return
    }

    const eventId = crypto.randomUUID()
    const rawJson = JSON.stringify(rawEvent)
    this.diagnostics.recordRaw(eventId, rawJson)

    // Host preprocessor: optional last-mile transform before the processor's
    // gates. Null return drops the event with an auditable skip:preprocess
    // row so a host rule (e.g. block image-only messages) is traceable in
    // diagnostics the same way the processor's own skips are.
    let preprocessed: SlackRawEvent = rawEvent
    if (this.preprocessEvent) {
      const next = await this.preprocessEvent(rawEvent)
      if (signal?.aborted) return
      if (next === null) {
        this.diagnostics.recordProcessed(eventId, "skip:preprocess", rawJson)
        return
      }
      preprocessed = next
    }

    const result = this.processor.process(preprocessed)

    if (result.skip) {
      this.diagnostics.recordProcessed(eventId, result.reason, rawJson)
      return
    }

    // Await deliver so the firehose handler can chain it back to flume's
    // serial queue: broadcaster offsets land in receive order even if the
    // notify path ever becomes truly async.
    await this.deliver(
      notify,
      eventId,
      rawJson,
      result.content,
      result.meta,
      result.shouldReact ? { channel: result.channel, timestamp: result.timestamp } : null,
      signal,
    )
  }

  private async deliver(
    notify: NotifyFn,
    eventId: string,
    rawJson: string,
    content: string,
    meta: Record<string, string>,
    reaction: ReactionTarget | null,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return
    try {
      await notify(content, meta)
    } catch (error) {
      if (signal?.aborted) return
      this.diagnostics.recordProcessed(eventId, "emitted:delivery-failed", content || rawJson)
      this.logger?.error("slack notify error", { error: errorMessageOf(error) })
      return
    }

    this.diagnostics.recordProcessed(eventId, "emitted", content)

    if (reaction && !signal?.aborted) {
      // Reaction is post-delivery cosmetic — fire-and-forget so a ~300ms
      // round-trip to slack.com/api/reactions.add does not gate the next
      // event's notify. Notify ordering is the contract; reactions are not.
      invokeCallback(
        () => this.postReaction(reaction, signal),
        (error: unknown) => {
          if (signal?.aborted) return
          const message = errorMessageOf(error)
          invokeCallback(() =>
            this.diagnostics.recordProcessed(eventId, "emitted:reaction-failed", message),
          )
          invokeCallback(() => this.logger?.warn("slack reaction failed", { error: message }))
        },
      )
    }
  }

  private async postReaction(target: ReactionTarget, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const res = await this.http.fetch({
      method: "POST",
      url: "https://slack.com/api/reactions.add",
      signal,
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        channel: target.channel,
        timestamp: target.timestamp,
        name: "eyes",
      }).toString(),
    })

    // Slack returns 200 with { ok: false, error: "..." } for logical errors
    // (already_reacted, channel_not_found, invalid_auth, ...). Promote those
    // to thrown errors so the diagnostic outcome above sees them.
    signal?.throwIfAborted()
    if (!res.ok) throw new Error(`slack reactions.add: HTTP ${res.status}`)
    const text = await res.text()
    signal?.throwIfAborted()
    const parsed = slackResponseSchema.safeParse(safeJsonParse(text))
    if (!parsed.success) throw new Error("slack reactions.add: invalid_response")
    if (!parsed.data.ok) {
      throw new Error(`slack reactions.add: ${parsed.data.error ?? "unknown"}`)
    }
  }
}

const isSlackRawEvent = (value: unknown): value is SlackRawEvent =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const safeJsonParse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const slackResponseSchema = authTestResponseSchema.pick({ ok: true, error: true })

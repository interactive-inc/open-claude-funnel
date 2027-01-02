import { minifySlackEvent } from "@/engine/connectors/minify-slack-event"
import type { SlackEvent, SlackMessageEvent } from "@/engine/connectors/slack-event-types"
import { requireTimestamp } from "@/require-timestamp"

export type SlackRawEvent = Record<string, unknown>

/**
 * Why the processor dropped an event. Mirrored verbatim into the diagnostic
 * log's processed `outcome` column so "Slack delivered it but no notification arrived" is
 * traceable to the exact gate that dropped it. The listener may additionally
 * record `skip:preprocess` for events a host preprocessor dropped before the
 * processor ran — that gate is outside this type.
 */
export type SlackSkipReason =
  | "skip:type"
  | "skip:subtype"
  | "skip:dedup"
  | "skip:self-user"
  | "skip:self-bot"

export type SlackProcessedSkip = { skip: true; reason: SlackSkipReason }

export type SlackProcessedEmit = {
  skip: false
  event: SlackEvent
  content: string
  meta: Record<string, string>
  shouldReact: boolean
  channel: string
  timestamp: string
}

export type SlackProcessed = SlackProcessedSkip | SlackProcessedEmit

const ALLOWED_EVENTS = new Set(["message", "app_mention"])
const ALLOWED_SUBTYPES = new Set<string | undefined>([
  undefined,
  "thread_broadcast",
  "bot_message",
  "file_share",
])

const DEDUP_WINDOW = 10_000

type Props = {
  ownBotUserId: string
  ownBotId: string
  minify?: boolean
  now?: () => number
}

const getString = (event: SlackRawEvent, key: string): string | undefined => {
  const value = event[key]

  return typeof value === "string" ? value : undefined
}

export class FunnelSlackEventProcessor {
  private readonly ownBotUserId: string
  private readonly ownBotId: string
  private readonly minify: boolean
  private readonly now: () => number
  private previousTime: number | undefined
  private readonly dedup = new Map<string, number>()

  constructor(props: Props) {
    this.ownBotUserId = props.ownBotUserId
    this.ownBotId = props.ownBotId
    this.minify = props.minify ?? true
    this.now = props.now ?? (() => Date.now())
  }

  process(event: SlackRawEvent): SlackProcessed {
    const eventType = getString(event, "type")

    if (!eventType || !ALLOWED_EVENTS.has(eventType)) return { skip: true, reason: "skip:type" }

    const subtype = event.subtype

    if ((subtype !== undefined && typeof subtype !== "string") || !ALLOWED_SUBTYPES.has(subtype))
      return { skip: true, reason: "skip:subtype" }

    const channelId = getString(event, "channel") ?? ""
    const eventTs = getString(event, "event_ts")?.trim() || getString(event, "ts")?.trim()
    const dedupKey = channelId.trim() && eventTs ? JSON.stringify([channelId, eventTs]) : null
    const now = requireTimestamp(this.now())
    // Keep the remaining window for each identity when the host clock moves back.
    if (this.previousTime !== undefined && now < this.previousTime) {
      const delta = now - this.previousTime
      for (const [key, timestamp] of this.dedup) this.dedup.set(key, timestamp + delta)
    }
    this.previousTime = now
    const seenAt = dedupKey === null ? undefined : this.dedup.get(dedupKey)

    if (seenAt !== undefined && seenAt >= now - DEDUP_WINDOW)
      return { skip: true, reason: "skip:dedup" }

    const userId = getString(event, "user")
    const botId = getString(event, "bot_id")

    if (this.ownBotUserId && userId === this.ownBotUserId)
      return { skip: true, reason: "skip:self-user" }
    if (this.ownBotId && botId === this.ownBotId) return { skip: true, reason: "skip:self-bot" }

    const rawText = getString(event, "text") ?? ""
    const mentioned = this.ownBotUserId !== "" && rawText.includes(`<@${this.ownBotUserId}>`)
    const threadTs = getString(event, "thread_ts") ?? getString(event, "ts") ?? ""
    const ts = getString(event, "ts") ?? ""
    const source = eventType === "app_mention" ? "app_mention" : "message"
    const emitted = this.minify ? minifySlackEvent(event) : event

    const message: SlackMessageEvent = {
      kind: "message",
      channel: channelId,
      user: userId ?? "",
      rawText,
      text: stripMention(rawText, this.ownBotUserId),
      threadTs,
      ts,
      isThreadRoot: threadTs === ts,
      mentioned,
      source,
    }
    const content = JSON.stringify(emitted)
    if (content === undefined) throw new Error("Slack event could not be serialized")
    if (dedupKey !== null) this.dedup.set(dedupKey, now)
    for (const [key, timestamp] of this.dedup) {
      if (timestamp < now - DEDUP_WINDOW) this.dedup.delete(key)
    }

    return {
      skip: false,
      event: message,
      content,
      meta: {
        event_type: "slack",
        channel_id: channelId,
        user_id: userId ?? "",
        mentioned: String(mentioned),
        thread_ts: threadTs,
      },
      shouldReact: mentioned,
      channel: channelId,
      timestamp: ts,
    }
  }
}

const stripMention = (text: string, botUserId: string): string =>
  (botUserId ? text.replaceAll(`<@${botUserId}>`, "") : text).trim()

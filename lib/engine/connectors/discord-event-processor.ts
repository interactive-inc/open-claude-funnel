export type DiscordInboundMessage = {
  authorId: string
  authorIsBot: boolean
  channelId: string
  guildId: string | null
  mentionedUserIds: string[]
  raw: unknown
}

export type DiscordProcessedSkip = { skip: true }

export type DiscordProcessedEmit = {
  skip: false
  content: string
  meta: Record<string, string>
}

export type DiscordProcessed = DiscordProcessedSkip | DiscordProcessedEmit

type Props = {
  ownUserId: string
}

export class FunnelDiscordEventProcessor {
  private readonly ownUserId: string

  constructor(props: Props) {
    this.ownUserId = props.ownUserId
  }

  process(message: DiscordInboundMessage): DiscordProcessed {
    // Only the connector's own posts are dropped. Other bots are forwarded like
    // any author; whether to act on them is the subscriber's decision.
    if (this.ownUserId !== "" && message.authorId === this.ownUserId) return { skip: true }

    const mentioned = this.ownUserId ? message.mentionedUserIds.includes(this.ownUserId) : false
    const content = JSON.stringify(message.raw)
    if (content === undefined) throw new Error("Discord event could not be serialized")

    return {
      skip: false,
      content,
      meta: {
        event_type: "discord",
        channel_id: message.channelId,
        user_id: message.authorId,
        author_is_bot: String(message.authorIsBot),
        mentioned: String(mentioned),
        guild_id: message.guildId ?? "",
      },
    }
  }
}

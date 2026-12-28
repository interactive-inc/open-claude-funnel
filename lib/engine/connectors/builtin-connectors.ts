import type { ConnectorDescriptor } from "@/engine/connectors/connector-descriptor"
import { discordConnector } from "@/engine/connectors/discord-connector"
import { scheduleConnector } from "@/engine/connectors/schedule-connector"
import { slackConnector } from "@/engine/connectors/slack-connector"

export const builtinConnectors = (): ConnectorDescriptor[] => [
  slackConnector(),
  discordConnector(),
  scheduleConnector(),
]

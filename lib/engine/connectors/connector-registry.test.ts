import { MemoryFunnelHttpClient } from "@/engine/http/memory-http-client"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { FunnelConnectorRegistry } from "@/engine/connectors/connector-registry"
import { scheduleConnector } from "@/engine/connectors/schedule-connector"
import type { ScheduleConnectorConfig } from "@/engine/connectors/schedule-connector-schema"
import { slackConnector } from "@/engine/connectors/slack-connector"
import type { SlackConnectorConfig } from "@/engine/connectors/slack-connector-schema"
import { MemoryConnectorDiagnosticLog } from "@/engine/diagnostic-log/memory-diagnostic-log"

const slackConfig: SlackConnectorConfig = {
  id: "co-1",
  type: "slack",
  name: "ops",
  botToken: "xoxb-x",
  appToken: "xapp-x",
  minify: true,
}

let diagnosticLog: MemoryConnectorDiagnosticLog

beforeEach(() => {
  diagnosticLog = new MemoryConnectorDiagnosticLog()
})

describe("FunnelConnectorRegistry diagnosticLog wiring", () => {
  test("without diagnostic storage the shared abort still prevents Slack authentication", async () => {
    const controller = new AbortController()
    const http = new MemoryFunnelHttpClient()
    const registry = new FunnelConnectorRegistry({
      descriptors: [slackConnector()],
      signal: controller.signal,
      http,
    })
    const listener = registry.createListener("ch-uuid-1", slackConfig)
    controller.abort(new Error("host stopped"))
    await expect(listener.start(async () => {})).rejects.toThrow("host stopped")
    expect(http.calls).toHaveLength(0)
  })

  test("throws for a connector type whose descriptor was not registered", () => {
    const registry = new FunnelConnectorRegistry({ descriptors: [] })

    expect(() => registry.createListener("ch-uuid-1", slackConfig)).toThrow(
      /unknown connector type/,
    )
  })
})

describe("FunnelConnectorRegistry → FlumeSlackSource integration", () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket

  type WsListener = (event: { data?: unknown; code?: number; reason?: string }) => void

  class FakeWebSocket {
    static OPEN = 1
    static CLOSED = 3
    readyState: number = FakeWebSocket.OPEN
    url: string
    private readonly listeners: Record<string, WsListener[]> = {}

    constructor(url: string | URL) {
      this.url = String(url)
      // Defer hello to the next tick so the source has time to subscribe.
      setTimeout(() => {
        for (const handler of this.listeners["message"] ?? []) {
          handler({ data: JSON.stringify({ type: "hello" }) })
        }
      }, 0)
    }

    addEventListener(type: string, handler: WsListener): void {
      if (!this.listeners[type]) this.listeners[type] = []
      this.listeners[type]!.push(handler)
    }

    removeEventListener(): void {}

    send(): void {}

    close(): void {
      this.readyState = FakeWebSocket.CLOSED
      for (const handler of this.listeners["close"] ?? []) {
        handler({ code: 1000, reason: "" })
      }
    }
  }

  beforeEach(() => {
    globalThis.fetch = (async (url: string | URL) => {
      const target = String(url)
      if (target === "https://slack.com/api/auth.test") {
        return new Response(JSON.stringify({ ok: true, user_id: "U", bot_id: "B" }), {
          status: 200,
        })
      }
      if (target === "https://slack.com/api/apps.connections.open") {
        return new Response(JSON.stringify({ ok: true, url: "wss://slack.example/ws" }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
  })

  test("started → connected path records both rows under the diagnosticLog the registry injected", async () => {
    const registry = new FunnelConnectorRegistry({
      descriptors: [slackConnector()],
      diagnosticLog,
    })

    const listener = registry.createListener("ch-uuid-1", slackConfig)
    await listener.start(async () => {})
    const statuses = diagnosticLog.queryConnection({ type: "slack" }).map((row) => row.status)

    expect(statuses).toContain("started")
    expect(statuses).toContain("connected")
    expect(diagnosticLog.queryConnection({ channelId: "ch-uuid-1" })).toContainEqual(
      expect.objectContaining({ connectorId: "co-1", status: "connected" }),
    )

    await listener.stop()
  })

  test.each([503, 429, 400, 200])(
    "Slack transient auth.test response (%i) permits recovery",
    async (status) => {
      const healthyFetch = globalThis.fetch
      const response = Response.json(
        status === 400 ? { ok: true } : { ok: false, error: "internal_error" },
        { status },
      )
      globalThis.fetch = (async () => response) as unknown as typeof fetch
      const registry = new FunnelConnectorRegistry({
        descriptors: [slackConnector()],
        diagnosticLog,
      })
      const listener = registry.createListener("channel", slackConfig)
      await expect(listener.start(async () => {})).rejects.toThrow(
        status === 200 ? "internal_error" : `Slack auth.test HTTP ${status}`,
      )
      expect(response.bodyUsed).toBe(status === 200)
      expect(diagnosticLog.queryConnection({}).map((entry) => entry.status)).not.toContain(
        "auth-failed",
      )
      globalThis.fetch = healthyFetch
      await listener.start(async () => {})
      await listener.stop()
    },
  )

  test("auth.test transport failures are connection errors, not credential rejections", async () => {
    const registry = new FunnelConnectorRegistry({
      http: new MemoryFunnelHttpClient().on(() => {
        throw new Error("socket connection closed")
      }),
      descriptors: [slackConnector()],
      diagnosticLog,
    })

    const listener = registry.createListener("ch-uuid-1", slackConfig)

    await expect(listener.start(async () => {})).rejects.toThrow("socket connection closed")

    const statuses = diagnosticLog.queryConnection({ type: "slack" }).map((row) => row.status)

    expect(statuses).toContain("error")
    expect(statuses).not.toContain("auth-failed")
  })
})

describe("FunnelConnectorRegistry adapter dispatch", () => {
  const scheduleConfig: ScheduleConnectorConfig = {
    id: "co-2",
    type: "schedule",
    name: "cron",
    entries: [],
  }

  test("builds an adapter for a callable type and returns null for schedule", () => {
    const registry = new FunnelConnectorRegistry({
      descriptors: [slackConnector(), scheduleConnector()],
    })

    expect(registry.createAdapter(slackConfig)).not.toBeNull()
    expect(registry.createAdapter(scheduleConfig)).toBeNull()
  })
})

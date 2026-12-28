import { describe, expect, test } from "bun:test"
import { FunnelDiscordAdapter } from "@/engine/connectors/discord-adapter"
import { MemoryFunnelHttpClient } from "@/engine/http/memory-http-client"

describe("Discord", () => {
  const setup = () => {
    const http = new MemoryFunnelHttpClient().on(() => ({ body: '{"ok":true}' }))
    const adapter = new FunnelDiscordAdapter({
      config: { id: "source", name: "source", type: "discord", botToken: "example-token" },
      http,
    })
    return { http, adapter }
  }

  test("sends the same body it inspected for presence", async () => {
    const { http, adapter } = setup()
    let reads = 0
    await adapter.call({
      method: "POST",
      path: "messages",
      get body() {
        return ++reads === 1 ? { content: "original" } : undefined
      },
    })
    expect(http.calls[0]!.body).toBe(JSON.stringify({ content: "original" }))
    expect(reads).toBe(1)
  })

  for (const method of ["GET", "HEAD"] as const) {
    test(`${method} does not evaluate an unused request body`, async () => {
      const { http, adapter } = setup()
      await expect(
        adapter.call({
          method,
          path: "messages",
          get body(): undefined {
            throw new Error("unused body was read")
          },
        }),
      ).resolves.not.toBeUndefined()
      expect(http.calls).toHaveLength(1)
      expect(http.calls[0]!.body).toBeUndefined()
    })
  }

  for (const leadingSlash of [false, true]) {
    test(`captures its ${leadingSlash ? "absolute" : "relative"} API path once`, async () => {
      const { http, adapter } = setup()
      let reads = 0
      await adapter.call({
        method: "GET",
        get path() {
          return ++reads === 1 ? `${leadingSlash ? "/" : ""}messages` : "/other"
        },
      })
      expect(http.calls[0]!.url).toBe("https://discord.com/api/v10/messages")
      expect(reads).toBe(1)
    })
  }
})

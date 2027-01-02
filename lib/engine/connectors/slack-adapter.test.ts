import { describe, expect, vi, test } from "vitest"
import { FunnelSlackAdapter } from "@/engine/connectors/slack-adapter"
import { MemoryFunnelHttpClient } from "@/engine/http/memory-http-client"

const config = {
  type: "slack" as const,
  id: "slack-id",
  name: "test",
  botToken: "xoxb-test",
  appToken: "xapp-test",
  minify: true,
}

function fixture(body = '{"ok":true}') {
  const http = new MemoryFunnelHttpClient().on(() => ({ body }))
  return { adapter: new FunnelSlackAdapter({ config, http }), calls: http.calls }
}

describe("FunnelSlackAdapter", () => {
  test("default transport posts an empty form with the bot token for auth.test", async () => {
    const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}'))
    try {
      const adapter = new FunnelSlackAdapter({ config })
      expect(await adapter.call({ method: "post", path: "auth.test" })).toEqual({ ok: true })
      expect(send).toHaveBeenCalledWith(
        "https://slack.com/api/auth.test",
        expect.objectContaining({
          method: "POST",
          body: "",
          headers: expect.objectContaining({
            Authorization: "Bearer xoxb-test",
            "Content-Type": "application/x-www-form-urlencoded",
          }),
        }),
      )
    } finally {
      send.mockRestore()
    }
  })

  test.each([
    { ok: false, error: "channel_not_found" },
    { ok: false, error: "ratelimited", retryAfter: 30 },
  ])("preserves Slack errors ($error)", async (payload) => {
    const { adapter } = fixture(JSON.stringify(payload))
    expect(await adapter.call({ method: "post", path: "chat.postMessage" })).toEqual(payload)
  })

  test("reports non-JSON responses as failures", async () => {
    const { adapter } = fixture("not json")
    expect(await adapter.call({ method: "post", path: "auth.test" })).toMatchObject({ ok: false })
  })

  test.each(["1.0", undefined])("posts a message with threadTs=%s", async (threadTs) => {
    const { adapter, calls } = fixture()
    const text = "hi & + = こんにちは"
    await adapter.postMessage({ channel: "C1", text, threadTs })
    expect(calls).toMatchObject([{ method: "POST", url: "https://slack.com/api/chat.postMessage" }])
    expect([...new URLSearchParams(calls[0]!.body)].sort()).toEqual([
      ["channel", "C1"],
      ["text", text],
      ...(threadTs ? [["thread_ts", threadTs]] : []),
    ])
  })

  test.each([
    ["addReaction", "reactions.add"],
    ["removeReaction", "reactions.remove"],
  ] as const)("%s sends the full form to %s", async (operation, path) => {
    const { adapter, calls } = fixture()
    const reaction = { channel: "C1", timestamp: "1.0", name: "eyes" }
    await adapter[operation](reaction)
    expect(calls).toMatchObject([{ method: "POST", url: "https://slack.com/api/" + path }])
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual(reaction)
  })
})

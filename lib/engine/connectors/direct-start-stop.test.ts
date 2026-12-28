import { describe, expect, test } from "bun:test"
import { FunnelFlumeDiscordListener } from "@/engine/connectors/discord-flume-listener"

describe("Discord", () => {
  const build = () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    let opens = 0
    const capture = async (options: { signal?: AbortSignal }) => {
      opens++
      signal = options.signal
      entered.resolve()
      await release.promise
      options.signal?.throwIfAborted()
    }
    class Discord extends FunnelFlumeDiscordListener {
      protected override runStart(options: { signal?: AbortSignal }) {
        return capture(options)
      }
    }
    const listener = new Discord({
      config: { id: "source", name: "source", type: "discord", botToken: "example-token" },
    })
    return { listener, entered, release, signal: () => signal, opens: () => opens }
  }

  test("direct stop cancels an in-flight start", async () => {
    const run = build()
    const starting = run.listener.start(async () => {})
    try {
      await run.entered.promise
      await run.listener.stop()
      expect(run.signal()?.aborted).toBe(true)
      run.release.resolve()
      await expect(starting).rejects.toMatchObject({ name: "AbortError" })
    } finally {
      run.release.resolve()
      await starting.catch(() => {})
      await run.listener.stop()
    }
  })

  test("duplicate starts cannot open a second source", async () => {
    const run = build()
    const starting = run.listener.start(async () => {})
    try {
      await run.entered.promise
      const duplicate = run.listener.start(async () => {})
      run.release.resolve()
      await starting
      await expect(duplicate).rejects.toThrow("already starting or running")
      expect(run.opens()).toBe(1)
    } finally {
      run.release.resolve()
      await starting.catch(() => {})
      await run.listener.stop()
    }
  })

  test("a canceled startup's late failure cannot stop its replacement", async () => {
    const run = build()
    const first = run.listener.start(async () => {})
    let replacement: Promise<void> | undefined
    try {
      await run.entered.promise
      await run.listener.stop()
      replacement = run.listener.start(async () => {})
      run.release.resolve()
      await expect(first).rejects.toMatchObject({ name: "AbortError" })
      await replacement
      expect(run.opens()).toBe(2)
      expect(run.signal()?.aborted).toBe(false)
      await run.listener.stop()
      expect(run.signal()?.aborted).toBe(true)
    } finally {
      run.release.resolve()
      await Promise.allSettled([first, replacement])
      await run.listener.stop()
    }
  })
})

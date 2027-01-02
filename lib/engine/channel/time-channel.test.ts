import { describe, expect, test } from "bun:test"
import { timeChannel } from "@/engine/channel/time-channel"
import { MemoryFunnelLogger } from "@/engine/logger/memory-logger"
import { MemoryFunnelClock } from "@/engine/time/memory-clock"
import { Flume, createFlumeDefaultDeps, type FlumeTimeSourceState } from "@interactive-inc/flume"
const context = {
  channelId: "clock",
  channelName: "clock",
  signal: new AbortController().signal,
  logger: new MemoryFunnelLogger(),
  clock: new MemoryFunnelClock(),
}
describe("time channel state ownership", () => {
  test("captures the source settings once and preserves the host state receiver across builds", async () => {
    class State {
      #loads = 0
      async load() {
        this.#loads++
        return null
      }
      async save() {}
      get loads() {
        return this.#loads
      }
    }
    const state = new State()
    let reads = 0
    let idReads = 0
    const transform = () => ({ content: "original" })
    const options = {
      get id() {
        idReads++
        return "clock"
      },
      cron: "* * * * *",
      transform,
      get statePersister() {
        reads++
        return reads === 1 ? state : undefined
      },
    }
    const channel = timeChannel(options)
    options.cron = "invalid"
    options.transform = () => ({ content: "replacement" })
    for (let index = 0; index < 2; index++) {
      const runtime = await channel.build(context)
      expect(runtime.transform).toBe(transform)
      const running = await new Flume({ sources: runtime.sources }).open()
      if (running instanceof Error) throw running
      await running.close()
      await running.drain()
    }
    expect(state.loads).toBe(2)
    expect(reads).toBe(1)
    expect(idReads).toBe(1)
  })

  test.each(["default", "missed"] as const)(
    "replays and saves the expected ticks for %s policy",
    async (mode) => {
      const now = Date.UTC(2026, 0, 1, 12)
      const policy = { mode: "missed" as const, maxWindowMs: 120000 }
      let state: FlumeTimeSourceState = { lastFiredAt: now - 180000 }
      const channel = timeChannel({
        id: "clock",
        cron: "* * * * *",
        ...(mode === "missed" ? { catchupPolicy: policy } : {}),
        statePersister: {
          load: async () => state,
          save: async (value) => {
            state = value
          },
        },
      })
      policy.maxWindowMs = 0
      const runtime = await channel.build(context)
      const ticks: unknown[] = []
      const running = await new Flume({
        sources: runtime.sources,
        deps: { ...createFlumeDefaultDeps(), now: () => now },
        onEvent: (item) => {
          if (item.kind === "event") ticks.push(item.event.data)
        },
      }).open()
      if (running instanceof Error) throw running
      await running.close()
      await running.drain()
      const expected = mode === "missed" ? [now - 60000, now] : [now]
      expect(ticks).toEqual(expected.map((firedAt) => expect.objectContaining({ firedAt })))
      expect(state.lastFiredAt).toBe(now)
    },
  )

  test("builds a time source without a directory or persistence", async () => {
    const runtime = await timeChannel({ id: "clock", cron: "* * * * *" }).build(context)
    expect(runtime.sources).toHaveLength(1)
  })
})

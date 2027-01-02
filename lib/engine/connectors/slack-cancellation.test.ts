import { expect, test } from "bun:test"
import {
  FunnelFlumeSlackListener,
  type SlackPreprocessEvent,
} from "@/engine/connectors/slack-flume-listener"
import { MemoryFunnelHttpClient, type MemoryHttpHandler } from "@/engine/http/memory-http-client"
import { MemoryConnectorDiagnosticLog } from "@/engine/diagnostic-log/memory-diagnostic-log"
import type { FlumeRuntimeDeps } from "@interactive-inc/flume"
import type { NotifyFn } from "@/engine/connectors/connector-listener"
import type { HttpRequest } from "@/engine/http/http-client"

type SocketEvent = { data?: string; code?: number; reason?: string }
type Handler = (event: SocketEvent) => void
class Socket {
  static instances: Socket[] = []
  static OPEN = 1
  static CLOSED = 3
  readyState = 1
  private handlers = new Map<string, Set<Handler>>()
  constructor() {
    Socket.instances.push(this)
    setTimeout(() => this.emit({ type: "hello" }), 0)
  }
  addEventListener(type: string, handler: Handler): void {
    const set = this.handlers.get(type) ?? new Set()
    set.add(handler)
    this.handlers.set(type, set)
  }
  removeEventListener(type: string, handler: Handler): void {
    this.handlers.get(type)?.delete(handler)
  }
  send(): void {}
  close(): void {
    this.readyState = 3
    for (const handler of this.handlers.get("close") ?? []) handler({ code: 1000, reason: "" })
  }
  emit(frame: Record<string, unknown>): void {
    for (const handler of this.handlers.get("message") ?? [])
      handler({ data: JSON.stringify(frame) })
  }
}

type Options = {
  preprocessEvent?: SlackPreprocessEvent
  reaction?: MemoryHttpHandler
  auth?: MemoryHttpHandler
}
const createContext = (options: Options) => {
  const host = new AbortController()
  const ownership = new AbortController()
  const log = new MemoryConnectorDiagnosticLog()
  const http = new MemoryFunnelHttpClient().on((request) => {
    if (request.url.endsWith("auth.test"))
      return (
        options.auth?.(request) ?? {
          body: JSON.stringify({ ok: true, user_id: "BOT", bot_id: "BOT_ID" }),
        }
      )
    return options.reaction?.(request) ?? { body: JSON.stringify({ ok: true }) }
  })
  const listener = new FunnelFlumeSlackListener({
    config: {
      id: "source",
      type: "slack",
      name: "events",
      botToken: "xoxb-example",
      appToken: "xapp-example",
      minify: true,
    },
    signal: host.signal,
    http,
    diagnosticLog: log,
    preprocessEvent: options.preprocessEvent,
    flumeDeps: {
      // The source only uses the transport methods exercised by this typed IO fixture.
      WebSocket: Socket as unknown as FlumeRuntimeDeps["WebSocket"],
      fetch: async () => Response.json({ ok: true, url: "wss://socket.example" }),
    },
  })
  let eventNumber = 0
  const emit = (text: string, type = "events_api") =>
    Socket.instances.at(-1)!.emit({
      type,
      envelope_id: String(++eventNumber),
      payload: {
        event: { type: "message", user: "USER", channel: "C1", ts: String(eventNumber), text },
      },
    })
  return { listener, http, log, emit, host, ownership }
}
const setup = async (options: Options & { notify: NotifyFn }) => {
  const context = createContext(options)
  await context.listener.start(options.notify, context.ownership.signal)
  return context
}
const cancel = async (
  context: ReturnType<typeof createContext>,
  owner: "host" | "ownership" | "direct",
) => {
  if (owner === "direct") await context.listener.stop()
  else context[owner].abort()
}

for (const threaded of [false, true]) {
  for (const mutate of [false, true]) {
    test(`reaction targets the received message (threaded=${threaded}, mutate=${mutate})`, async () => {
      const requested = Promise.withResolvers<HttpRequest>()
      let thread: string | undefined
      const context = await setup({
        preprocessEvent: (event) => (threaded ? { ...event, thread_ts: "0" } : event),
        notify: async (_content, meta) => {
          thread = meta?.thread_ts
          if (mutate && meta) {
            meta.channel_id = "OTHER"
            meta.thread_ts = "changed"
          }
        },
        reaction: (request) => {
          requested.resolve(request)
          return { body: JSON.stringify({ ok: true }) }
        },
      })
      const timer = setTimeout(() => requested.reject(new Error("reaction timed out")), 1000)
      try {
        context.emit("hello <@BOT>")
        const request = await requested.promise
        const form = new URLSearchParams(request.body)
        expect(form.get("channel")).toBe("C1")
        expect(form.get("timestamp")).toBe("1")
        expect(thread).toBe(threaded ? "0" : "1")
      } finally {
        clearTimeout(timer)
        await context.listener.stop()
      }
    })
  }
}

for (const owner of ["host", "ownership", "direct"] as const) {
  test(`${owner} cancellation prevents delayed preprocessing from delivering new input`, async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let delivered = 0
    const context = await setup({
      preprocessEvent: async (event) => {
        entered.resolve()
        await release.promise
        return event
      },
      notify: async () => {
        delivered++
      },
    })
    try {
      context.emit("input")
      await entered.promise
      await cancel(context, owner)
      release.resolve()
      await Bun.sleep(0)
      expect(delivered).toBe(0)
    } finally {
      release.resolve()
      await context.listener.stop()
    }
  })

  test(`${owner} cancellation during notify prevents a new cosmetic reaction`, async () => {
    const notified = Promise.withResolvers<void>()
    const context = await setup({
      notify: async () => {
        await cancel(context, owner)
        await context.listener.stop()
        notified.resolve()
      },
    })
    try {
      context.emit("hello <@BOT>")
      await notified.promise
      await Bun.sleep(0)
      expect(context.http.calls.filter((request) => request.url.endsWith("reactions.add"))).toEqual(
        [],
      )
    } finally {
      await context.listener.stop()
    }
  })

  test(`${owner} cancellation reaches a pending reaction and is not reported as an API failure`, async () => {
    const requested = Promise.withResolvers<HttpRequest>()
    const response = Promise.withResolvers<{ body: string }>()
    const context = await setup({
      notify: async () => {},
      reaction: async (request) => {
        requested.resolve(request)
        return response.promise
      },
    })
    try {
      context.emit("hello <@BOT>")
      const request = await requested.promise
      await cancel(context, owner)
      expect(request.signal?.aborted).toBe(true)
      response.resolve({ body: JSON.stringify({ ok: false, error: "canceled response" }) })
      await Bun.sleep(0)
      expect(context.log.queryProcessed({ outcome: "emitted:reaction-failed" })).toEqual([])
    } finally {
      response.resolve({ body: JSON.stringify({ ok: true }) })
      await context.listener.stop()
    }
  })
}

test("direct stop cancels pending authentication and cannot reopen a late connection", async () => {
  const requested = Promise.withResolvers<HttpRequest>()
  const response = Promise.withResolvers<{ body: string }>()
  const authenticated = { body: JSON.stringify({ ok: true, user_id: "BOT", bot_id: "BOT_ID" }) }
  let authCalls = 0
  const context = createContext({
    auth: async (request) => {
      if (++authCalls > 1) return authenticated
      requested.resolve(request)
      return response.promise
    },
  })
  const socketsBefore = Socket.instances.length
  const startup = context.listener
    .start(async () => {}, context.ownership.signal)
    .then(
      () => null,
      (error: unknown) => error,
    )
  try {
    const request = await requested.promise
    await context.listener.stop()
    expect(request.signal?.aborted).toBe(true)
    expect(Socket.instances).toHaveLength(socketsBefore)
    await context.listener.start(async () => {}, context.ownership.signal)
    response.resolve(authenticated)
    expect(await startup).toMatchObject({ name: "AbortError" })
    expect(context.listener.isAlive()).toBe(true)
    expect(Socket.instances).toHaveLength(socketsBefore + 1)
  } finally {
    response.resolve({ body: JSON.stringify({ ok: true }) })
    await startup
    await context.listener.stop()
  }
})

test.each([{}, { user_id: "  ", bot_id: "B" }])(
  "invalid Slack identity %j does not open a socket and permits retry",
  async (identity) => {
    let body = JSON.stringify({ ok: true, ...identity })
    const { listener, log } = createContext({
      auth: () => ({ body }),
    })
    const before = Socket.instances.length
    try {
      await expect(listener.start(async () => {})).rejects.toThrow(
        "Invalid Slack auth.test response",
      )
      expect(Socket.instances).toHaveLength(before)
      expect(log.queryConnection({}).some((row) => row.status === "auth-failed")).toBe(false)
      body = JSON.stringify({ ok: true, user_id: "USER" })
      await listener.start(async () => {})
      expect(Socket.instances).toHaveLength(before + 1)
    } finally {
      await listener.stop()
    }
  },
)

test("only events_api envelopes feed nested messages to preprocessing", async () => {
  const seen: unknown[] = []
  const delivered = Promise.withResolvers<void>()
  const context = await setup({
    preprocessEvent: (event) => {
      seen.push(event.text)
      return event
    },
    notify: async (_, meta) => {
      if (meta?.thread_ts === "2") delivered.resolve()
    },
  })
  try {
    context.emit("unsupported", "slash_commands")
    context.emit("accepted")
    await delivered.promise
    expect(seen).toEqual(["accepted"])
  } finally {
    await context.listener.stop()
  }
})

test("padded auth identities suppress self messages and allow another user", async () => {
  const users: string[] = []
  const delivered = Promise.withResolvers<void>()
  const context = await setup({
    auth: () => ({ body: JSON.stringify({ ok: true, user_id: " BOT ", bot_id: " B " }) }),
    preprocessEvent: (event) => ({
      ...event,
      user: event.text,
      bot_id: event.text === "OTHER_BOT" ? "B" : undefined,
    }),
    notify: async (_, meta) => {
      users.push(String(meta?.user_id))
      if (meta?.user_id === "OTHER") delivered.resolve()
    },
  })
  try {
    context.emit("BOT")
    context.emit("OTHER_BOT")
    context.emit("OTHER")
    await delivered.promise
    expect(users).toEqual(["OTHER"])
  } finally {
    await context.listener.stop()
  }
})

test("a duplicate Slack start cannot open another source or stop the active one", async () => {
  const context = await setup({ notify: async () => {} })
  const sockets = Socket.instances.length
  try {
    await expect(context.listener.start(async () => {}, context.ownership.signal)).rejects.toThrow(
      "already starting or running",
    )
    expect(Socket.instances).toHaveLength(sockets)
    expect(context.listener.isAlive()).toBe(true)
  } finally {
    await context.listener.stop()
  }
})

test("preprocessing from an old Slack lifecycle cannot deliver into a restarted source", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let oldDelivered = 0
  let newDelivered = 0
  let first = true
  const context = await setup({
    notify: async () => {
      oldDelivered++
    },
    preprocessEvent: async (event) => {
      if (first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return event
    },
  })
  try {
    context.emit("old input")
    await entered.promise
    await context.listener.stop()
    await context.listener.start(async () => {
      newDelivered++
    }, context.ownership.signal)
    release.resolve()
    await Bun.sleep(0)
    expect(oldDelivered).toBe(0)
    expect(newDelivered).toBe(0)
    context.emit("new input")
    await Bun.sleep(0)
    expect(newDelivered).toBe(1)
  } finally {
    release.resolve()
    await context.listener.stop()
  }
})

test.each([
  [401, "bad token\nprivate details", "HTTP 401"],
  [403, "invalid_auth", "invalid_auth"],
  [200, "invalid_auth\nprivate details", "unknown error"],
] as const)(
  "auth.test HTTP %i keeps free text out of diagnostics",
  async (status, error, detail) => {
    const { listener, log } = createContext({
      auth: () => ({ status, body: JSON.stringify({ ok: false, error }) }),
    })
    await expect(listener.start(async () => {})).rejects.toThrow(detail)
    const entries = log.queryConnection({})
    expect(entries.some((entry) => entry.status === "auth-failed")).toBe(status !== 200)
    expect(JSON.stringify(entries)).not.toContain("private details")
  },
)

test.each([
  [429, '{"ok":true}', "HTTP 429"],
  [502, "private text", "HTTP 502"],
  [200, "private text", "invalid_response"],
  [200, '{"ok":false,"error":"private text"}', "unknown"],
  [200, '{"ok":false,"error":"missing_scope"}', "missing_scope"],
] as const)(
  "reaction diagnostics use only status or code for %i %s",
  async (status, body, reason) => {
    const requested = Promise.withResolvers<void>()
    const context = await setup({
      notify: async () => {},
      reaction: () => {
        requested.resolve()
        return { status, body }
      },
    })
    try {
      context.emit("hello <@BOT>")
      await requested.promise
      await Bun.sleep(0)
      expect(
        context.log
          .queryProcessed({ outcome: "emitted:reaction-failed" })
          .map((row) => row.payload),
      ).toEqual(["slack reactions.add: " + reason])
      expect(context.log.queryProcessed({ outcome: "emitted" })).toHaveLength(1)
    } finally {
      await context.listener.stop()
    }
  },
)

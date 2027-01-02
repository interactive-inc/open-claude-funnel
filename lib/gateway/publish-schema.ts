import { z } from "zod"
import { recordSchema } from "@/record-schema"

/**
 * Shared schema for `POST /channels/:channel/publish` — used by both the
 * gateway route handler (input validation) and the CLI / programmable client
 * (request shape). The route resolves `channel` from the path; this body
 * covers everything else.
 */
export const publishRequestSchema = z
  .strictObject({
    content: z.string().min(1),
    meta: recordSchema(z.string()).optional(),
    connector: z.string().min(1).optional(),
    /**
     * Address the event to a single subscriber. When set, only the WS client that
     * declared this id at upgrade time (`?id=<subscriberId>`) receives it. Omit for
     * the default fanout. The route surfaces it to subscribers as `meta.target`.
     */
    target: z.string().regex(/\S/).optional(),
  })
  .refine(
    ({ target, meta }) =>
      meta?.target === undefined ||
      (meta.target.trim().length > 0 && (target === undefined || target === meta.target)),
    {
      path: ["meta", "target"],
      message: "expected a nonblank recipient consistent with target",
    },
  )

export type PublishRequest = z.infer<typeof publishRequestSchema>

export const publishResponseSchema = z.object({
  ok: z.literal(true),
  offset: z.number().int().nonnegative(),
})

export type PublishResponse = z.infer<typeof publishResponseSchema>

export type PublishResult =
  | { state: "ok"; offset: number }
  | { state: "offline" }
  | { state: "error"; reason: string }

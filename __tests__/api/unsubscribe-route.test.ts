// @vitest-environment node

/**
 * RAD-444 — POST /api/unsubscribe.
 *
 *  - RFC 8058 one-click (form `List-Unsubscribe=One-Click`, token in the query)
 *    → 200 plain text, recorded as `one_click`; invalid token → 400, nothing written;
 *  - the confirmation form (token field) → 303 to /unsubscribe?status=done,
 *    invalid → status=invalid, internal error → status=error (+ Sentry, no address);
 *  - a repeat is still a success and never duplicates the row;
 *  - GET only redirects to the confirmation page: a scanner's prefetch must never unsubscribe anyone;
 *  - invalid tokens: 30/min per IP, then 429; valid tokens: 10/min per subject, never per IP;
 *  - redirects use the canonical base, never the Host header.
 *
 * Real token + suppression modules over the in-memory fake db.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { createFakeDb, type FakeDb } from "../fixtures/announcement-fake-db"

const holder = vi.hoisted(() => ({ fake: null as unknown as { db: Record<string, unknown> } }))
const sentry = vi.hoisted(() => {
  const processors: Array<(event: Record<string, unknown>) => unknown> = []
  const scope = {
    setTag: vi.fn(),
    setExtra: vi.fn(),
    addEventProcessor: vi.fn((fn: (event: Record<string, unknown>) => unknown) => processors.push(fn)),
  }
  return {
    processors,
    scope,
    captureException: vi.fn(),
    withScope: vi.fn((cb: (s: typeof scope) => void) => cb(scope)),
  }
})

vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: (_t, prop: string) => holder.fake.db[prop] }),
}))
vi.mock("@sentry/nextjs", () => ({ withScope: sentry.withScope, captureException: sentry.captureException }))

import * as route from "@/app/api/unsubscribe/route"
import { RATE_LIMITS, resetRateLimits } from "@/lib/rate-limit"
import { createUnsubscribeToken } from "@/lib/unsubscribe-token"

let fake: FakeDb
let ipSeq = 0
let ip = "203.0.113.1"

beforeEach(() => {
  vi.clearAllMocks()
  sentry.processors.length = 0
  vi.unstubAllEnvs()
  vi.stubEnv("AUTH_SECRET", "route-test-secret")
  vi.stubEnv("NEXTAUTH_SECRET", "")
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example")
  resetRateLimits()
  fake = createFakeDb()
  holder.fake = fake as unknown as { db: Record<string, unknown> }
  ip = `203.0.113.${++ipSeq}`
})

function post(opts: { query?: string; form?: Record<string, string>; host?: string; rawBody?: string }) {
  const base = opts.host ? `http://${opts.host}` : "https://app.example"
  const url = `${base}/api/unsubscribe${opts.query ? `?${opts.query}` : ""}`
  const headers: Record<string, string> = { "x-real-ip": ip }
  if (opts.host) headers.host = opts.host
  let body: string | undefined
  if (opts.form) {
    headers["content-type"] = "application/x-www-form-urlencoded"
    body = new URLSearchParams(opts.form).toString()
  } else if (opts.rawBody !== undefined) {
    headers["content-type"] = "application/json"
    body = opts.rawBody
  }
  return route.POST(new NextRequest(url, { method: "POST", headers, body }))
}

function userToken() {
  const user = fake.addUser({ email: "Reader@Example.com" })
  return { user, token: createUnsubscribeToken({ kind: "user", userId: user.id }) }
}

describe("RFC 8058 one-click", () => {
  it("records a one_click opt-out and answers 200 plain text", async () => {
    const { user, token } = userToken()
    const res = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.text()).toBe("Unsubscribed.")
    expect(fake.suppressions).toEqual([
      expect.objectContaining({ userId: user.id, email: "reader@example.com", reason: "one_click" }),
    ])
  })

  it("answers 400 and writes nothing for an invalid token", async () => {
    const res = await post({ query: "token=bogus.token", form: { "List-Unsubscribe": "One-Click" } })
    expect(res.status).toBe(400)
    expect(res.headers.get("location")).toBeNull()
    expect(fake.suppressions).toEqual([])
  })

  it("is still 200 on a repeat, with one row", async () => {
    const { token } = userToken()
    for (let i = 0; i < 2; i++) {
      const res = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })
      expect(res.status).toBe(200)
    }
    expect(fake.suppressions).toHaveLength(1)
  })

  it("records a bare-address token too", async () => {
    const token = createUnsubscribeToken({ kind: "email", email: "tester@example.com" })
    const res = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })
    expect(res.status).toBe(200)
    expect(fake.suppressions).toEqual([expect.objectContaining({ userId: null, email: "tester@example.com" })])
  })

  it("answers 500 on an internal error and reports it without the address or request", async () => {
    const { token } = userToken()
    fake.db.user.findUnique.mockRejectedValueOnce(Object.assign(new Error("db down for reader@example.com"), { name: "DbError" }))

    const res = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })

    expect(res.status).toBe(500)
    expect(sentry.captureException).toHaveBeenCalledTimes(1)
    const reported = sentry.captureException.mock.calls[0][0] as Error
    expect(reported.message).not.toContain("@")
    expect(reported.message).toContain("DbError")
    // The scope strips the request (its query carries the token).
    const event = { request: { url: `https://app.example/api/unsubscribe?token=${token}` }, message: "x" }
    for (const p of sentry.processors) p(event)
    expect(event).not.toHaveProperty("request")
  })
})

describe("confirmation form", () => {
  it("records an unsubscribe and redirects 303 to status=done", async () => {
    const { user, token } = userToken()
    const res = await post({ form: { token } })

    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("https://app.example/unsubscribe?status=done")
    expect(fake.suppressions).toEqual([expect.objectContaining({ userId: user.id, reason: "unsubscribe" })])
  })

  it("redirects to status=invalid and writes nothing for a bad token", async () => {
    const res = await post({ form: { token: "nope" } })
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("https://app.example/unsubscribe?status=invalid")
    expect(fake.suppressions).toEqual([])
  })

  it("treats a missing or unparsable body as no fields → status=invalid", async () => {
    const empty = await post({})
    expect(empty.headers.get("location")).toBe("https://app.example/unsubscribe?status=invalid")
    const json = await post({ rawBody: "{not form" })
    expect(json.headers.get("location")).toBe("https://app.example/unsubscribe?status=invalid")
    expect(fake.suppressions).toEqual([])
  })

  it("redirects to status=error on an internal failure", async () => {
    const { token } = userToken()
    fake.db.emailSuppression.upsert.mockRejectedValueOnce(new Error("boom"))
    const res = await post({ form: { token } })
    expect(res.headers.get("location")).toBe("https://app.example/unsubscribe?status=error")
    expect(sentry.captureException).toHaveBeenCalledTimes(1)
  })

  it("is still done on a repeat, with one row", async () => {
    const { token } = userToken()
    await post({ form: { token } })
    const again = await post({ form: { token } })
    expect(again.headers.get("location")).toBe("https://app.example/unsubscribe?status=done")
    expect(fake.suppressions).toHaveLength(1)
  })

  it("redirects to the canonical base, never the Host header", async () => {
    const { token } = userToken()
    const res = await post({ form: { token }, host: "evil.example" })
    expect(res.headers.get("location")).toBe("https://app.example/unsubscribe?status=done")
  })
})

describe("route surface", () => {
  it("GET only redirects to the confirmation page and never writes (prefetch-safe)", async () => {
    const { token } = userToken()
    const res = route.GET(new NextRequest(`https://evil.example/api/unsubscribe?token=${token}`, { headers: { host: "evil.example" } }))
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe(`https://app.example/unsubscribe?token=${encodeURIComponent(token)}`)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(fake.suppressions).toEqual([])
    expect(fake.db.emailSuppression.upsert).not.toHaveBeenCalled()

    const bare = route.GET(new NextRequest("https://app.example/api/unsubscribe"))
    expect(bare.headers.get("location")).toBe("https://app.example/unsubscribe")
    expect(route.dynamic).toBe("force-dynamic")
  })

  it("answers a query-token POST with no readable form body as a one-click (plain status, no redirect)", async () => {
    const { user, token } = userToken()
    const res = await post({ query: `token=${token}` })
    expect(res.status).toBe(200)
    expect(res.headers.get("location")).toBeNull()
    expect(fake.suppressions).toEqual([expect.objectContaining({ userId: user.id, reason: "one_click" })])
    const bad = await post({ query: "token=bogus.token", rawBody: "{not form" })
    expect(bad.status).toBe(400)
  })

  it("rate-limits invalid tokens per IP: 429 after the budget, while valid tokens still succeed", async () => {
    const { limit } = RATE_LIMITS.unsubscribeIp
    expect(limit).toBe(30)
    for (let i = 0; i < limit; i++) {
      const res = await post({ form: { token: "x" } })
      expect(res.status).toBe(303)
    }
    const blocked = await post({ form: { token: "x" } })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get("retry-after")).toBeTruthy()
    expect((await post({ query: "token=x", form: { "List-Unsubscribe": "One-Click" } })).status).toBe(429)

    // Past the budget, a valid token from the same IP is still honoured, both ways.
    const { user, token } = userToken()
    const form = await post({ form: { token } })
    expect(form.status).toBe(303)
    expect(form.headers.get("location")).toBe("https://app.example/unsubscribe?status=done")
    expect((await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })).status).toBe(200)
    expect(fake.suppressions).toEqual([expect.objectContaining({ userId: user.id })])

    // Another IP still has its own budget.
    ip = "198.51.100.7"
    expect((await post({ form: { token: "x" } })).status).toBe(303)
  })

  it("never counts valid tokens against the per-IP budget", async () => {
    // Many recipients behind one provider IP: each token is a different subject.
    for (let i = 0; i < RATE_LIMITS.unsubscribeIp.limit + 5; i++) {
      const { token } = userToken()
      const res = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })
      expect(res.status).toBe(200)
    }
    // The invalid-token budget is untouched.
    expect((await post({ form: { token: "x" } })).status).toBe(303)
  })

  it("caps replays of one valid token per subject, without touching other subjects", async () => {
    const { limit } = RATE_LIMITS.unsubscribeSubject
    const { token } = userToken()
    for (let i = 0; i < limit; i++) {
      expect((await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })).status).toBe(200)
    }
    ip = "198.51.100.9" // a new IP does not reset the subject's budget
    const blocked = await post({ query: `token=${token}`, form: { "List-Unsubscribe": "One-Click" } })
    expect(blocked.status).toBe(429)
    expect(fake.suppressions).toHaveLength(1)
    const other = userToken()
    expect((await post({ query: `token=${other.token}`, form: { "List-Unsubscribe": "One-Click" } })).status).toBe(200)
  })
})

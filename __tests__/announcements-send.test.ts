// @vitest-environment node

/**
 * RAD-444 — lib/announcements/send.ts, the announcement plumbing.
 *
 * Nothing sends unless asked: a dry run touches neither Resend nor the
 * deliveries table. A send reserves each recipient's row as `sending` before
 * the call and records `sent`/`failed` after, so a rerun mails nobody twice; a
 * `failed` row (a 4xx) is retried, a `sending` row (unknown outcome: 5xx, no
 * status, a throw, a lost log write) is skipped unless `retryUnknown`. The user
 * is re-read right before each send, and a row at an old address fences the
 * person too. Claims are compare-and-swap. A send needs `limit`, which counts
 * send attempts only, and a passing link preflight (`fetch` is stubbed). Every
 * mail carries the footer link and both List-Unsubscribe headers. Only Resend
 * error NAMES are kept.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeDb, type FakeDb } from "./fixtures/announcement-fake-db"

const holder = vi.hoisted(() => ({ fake: null as unknown as { db: Record<string, unknown> } }))
const { sendMock } = vi.hoisted(() => ({
  sendMock: vi.fn<
    (...args: unknown[]) => Promise<{
      data: { id: string } | null
      error: { name: string; message: string; statusCode?: number | null } | null
    }>
  >(
    async () => ({ data: { id: "re_1" }, error: null })
  ),
}))

vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: (_t, prop: string) => holder.fake.db[prop] }),
}))
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock }
  },
}))

import {
  CONFIRM_HEADING,
  getCampaignStatus,
  renderAnnouncement,
  runAnnouncement,
  sendAnnouncementTest,
  type AnnouncementContent,
} from "@/lib/announcements/send"
import { verifyUnsubscribeToken } from "@/lib/unsubscribe-token"

let fake: FakeDb
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()

const CONTENT: AnnouncementContent = {
  campaign: "oss-launch",
  subject: "Radaric is open source",
  text: "Hello from Radaric.",
}

/** Every Resend call as { payload, options }. */
function calls() {
  return sendMock.mock.calls.map(([payload, options]) => ({
    payload: payload as { to: string; subject: string; text: string; html?: string; headers: Record<string, string>; replyTo?: string; from: string },
    options: options as { idempotencyKey?: string } | undefined,
  }))
}

beforeEach(() => {
  sendMock.mockReset()
  sendMock.mockImplementation(async () => ({ data: { id: `re_${sendMock.mock.calls.length}` }, error: null }))
  vi.unstubAllEnvs()
  vi.stubEnv("AUTH_SECRET", "send-test-secret")
  vi.stubEnv("NEXTAUTH_SECRET", "")
  vi.stubEnv("RESEND_API_KEY", "re_test_key")
  vi.stubEnv("EMAIL_FROM", "Radaric <news@example.com>")
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example")
  fake = createFakeDb()
  holder.fake = fake as unknown as { db: Record<string, unknown> }
  // The deployed confirm page, answering the preflight.
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(`<h1>${CONFIRM_HEADING}</h1>`, { status: 200 }))
  vi.unstubAllGlobals()
  vi.stubGlobal("fetch", fetchMock)
})

const send = (opts: Partial<Parameters<typeof runAnnouncement>[1]> = {}) =>
  runAnnouncement(CONTENT, { send: true, delayMs: 0, limit: 100, ...opts })

describe("renderAnnouncement", () => {
  it("appends the text footer with the page URL and sets both List-Unsubscribe headers", () => {
    const r = renderAnnouncement(CONTENT, "tok.mac")
    expect(r.subject).toBe("Radaric is open source")
    expect(r.text).toBe(
      "Hello from Radaric.\n\n--\nYou're receiving this because you have a Radaric account.\nUnsubscribe from announcements: https://app.example/unsubscribe?token=tok.mac"
    )
    expect(r.html).toBeUndefined()
    expect(r.headers).toEqual({
      "List-Unsubscribe": "<https://app.example/api/unsubscribe?token=tok.mac>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    })
  })

  it("replaces every {{unsubscribe_url}} in the text and then adds no footer", () => {
    const r = renderAnnouncement({ ...CONTENT, text: "Leave: {{unsubscribe_url}}\nAgain: {{unsubscribe_url}}" }, "t.m")
    expect(r.text).toBe("Leave: https://app.example/unsubscribe?token=t.m\nAgain: https://app.example/unsubscribe?token=t.m")
  })

  it("inserts the HTML footer before </body>, escaping the URL", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", 'https://app.example/"x&y')
    const r = renderAnnouncement({ ...CONTENT, html: "<html><body><p>Hi</p></BODY></html>" }, "t.m")
    expect(r.html).toBe(
      '<html><body><p>Hi</p><p style="color:#6b7280;font-size:12px">You\'re receiving this because you have a Radaric account. <a href="https://app.example/&quot;x&amp;y/unsubscribe?token=t.m">Unsubscribe from announcements</a>.</p></BODY></html>'
    )
  })

  it("appends the HTML footer when there is no </body>, and honours the placeholder", () => {
    const appended = renderAnnouncement({ ...CONTENT, html: "<p>Hi</p>" }, "t.m")
    expect(appended.html).toMatch(/^<p>Hi<\/p><p style="color:#6b7280;font-size:12px">.*<\/p>$/)
    const placed = renderAnnouncement({ ...CONTENT, html: '<a href="{{unsubscribe_url}}">out</a>' }, "t.m")
    expect(placed.html).toBe('<a href="https://app.example/unsubscribe?token=t.m">out</a>')
  })
})

describe("runAnnouncement — dry run", () => {
  it("sends nothing and writes nothing, reporting would_send and skips from current state", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    const b = fake.addUser({ email: "b@example.com" })
    fake.addDelivery({ campaign: "oss-launch", email: "b@example.com", status: "sent", userId: b.id })
    vi.stubEnv("RESEND_API_KEY", "")

    const report = await runAnnouncement(CONTENT, { send: false })

    expect(sendMock).not.toHaveBeenCalled()
    expect(fake.db.announcementDelivery.create).not.toHaveBeenCalled()
    expect(fake.db.announcementDelivery.update).not.toHaveBeenCalled()
    expect(fake.db.announcementDelivery.updateMany).not.toHaveBeenCalled()
    expect(report.mode).toBe("dry-run")
    expect(report.eligible).toBe(2)
    expect(report.outcomes).toEqual([
      { userId: a.id, email: "a@example.com", result: "would_send" },
      { userId: b.id, email: "b@example.com", result: "skipped_sent" },
    ])
    expect(report.counts).toMatchObject({ would_send: 1, skipped_sent: 1, sent: 0 })
  })
})

describe("runAnnouncement — send", () => {
  it("requires RESEND_API_KEY", async () => {
    vi.stubEnv("RESEND_API_KEY", "")
    await expect(send()).rejects.toThrow(/RESEND_API_KEY/)
  })

  it("writes sent rows and passes the idempotency key and both List-Unsubscribe headers", async () => {
    const a = fake.addUser({ email: "A@Example.com" })
    const b = fake.addUser({ email: "b@example.com" })

    const report = await send()

    expect(report.counts.sent).toBe(2)
    expect(calls().map((c) => c.payload.to)).toEqual(["a@example.com", "b@example.com"])
    const first = calls()[0]
    expect(first.options).toEqual({ idempotencyKey: `oss-launch/${a.id}` })
    expect(first.payload.from).toBe("Radaric <news@example.com>")
    expect(first.payload.subject).toBe("Radaric is open source")
    expect(first.payload.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
    const oneClick = /^<(.+)>$/.exec(first.payload.headers["List-Unsubscribe"])?.[1] ?? ""
    expect(oneClick.startsWith("https://app.example/api/unsubscribe?token=")).toBe(true)
    // The header's token unsubscribes exactly this user.
    expect(verifyUnsubscribeToken(new URL(oneClick).searchParams.get("token") ?? "")).toEqual({ kind: "user", userId: a.id })
    expect(first.payload.text).toContain("Unsubscribe from announcements: https://app.example/unsubscribe?token=")
    expect(fake.deliveries).toEqual([
      expect.objectContaining({ campaign: "oss-launch", userId: a.id, email: "a@example.com", status: "sent", resendId: "re_1", attempts: 1 }),
      expect.objectContaining({ campaign: "oss-launch", userId: b.id, email: "b@example.com", status: "sent", resendId: "re_2", attempts: 1 }),
    ])
  })

  it("passes from, replyTo and html through", async () => {
    fake.addUser({ email: "a@example.com" })
    await runAnnouncement(
      { ...CONTENT, from: "Kirill <k@example.com>", replyTo: "reply@example.com", html: "<p>Hi</p>" },
      { send: true, delayMs: 0, limit: 10 }
    )
    expect(calls()[0].payload).toMatchObject({ from: "Kirill <k@example.com>", replyTo: "reply@example.com" })
    expect(calls()[0].payload.html).toContain("Unsubscribe from announcements</a>")
  })

  it("sends 0 on a rerun after a full run", async () => {
    fake.addUser({ email: "a@example.com" })
    fake.addUser({ email: "b@example.com" })
    await send()
    sendMock.mockClear()

    const rerun = await send()

    expect(sendMock).not.toHaveBeenCalled()
    expect(rerun.counts).toMatchObject({ sent: 0, skipped_sent: 2 })
  })

  it("retries a failed row", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    fake.addDelivery({ campaign: "oss-launch", email: "a@example.com", status: "failed", error: "rate_limit_exceeded", userId: a.id })

    const report = await send()

    expect(report.counts.sent).toBe(1)
    expect(fake.deliveries).toEqual([expect.objectContaining({ status: "sent", attempts: 2, error: null })])
  })

  it("skips a sending row unless retryUnknown", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    fake.addDelivery({ campaign: "oss-launch", email: "a@example.com", status: "sending", userId: a.id })

    const skipped = await send()
    expect(sendMock).not.toHaveBeenCalled()
    expect(skipped.outcomes).toEqual([{ userId: a.id, email: "a@example.com", result: "skipped_unknown" }])

    const retried = await send({ retryUnknown: true })
    expect(retried.counts.sent).toBe(1)
    expect(fake.deliveries).toEqual([expect.objectContaining({ status: "sent", attempts: 2 })])
  })

  it("skips a user who unsubscribes between selection and send", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    const b = fake.addUser({ email: "b@example.com" })
    // The recipient list is read once; b opts out right after.
    const original = fake.db.announcementDelivery.findUnique.getMockImplementation()!
    fake.db.announcementDelivery.findUnique.mockImplementationOnce(async (arg) => {
      fake.addSuppression({ userId: b.id })
      return original(arg)
    })

    const report = await send()

    expect(report.eligible).toBe(2)
    expect(calls().map((c) => c.payload.to)).toEqual(["a@example.com"])
    expect(report.outcomes.find((o) => o.userId === b.id)?.result).toBe("skipped_suppressed")
    expect(fake.deliveries.map((d) => d.userId)).toEqual([a.id])
  })

  it("counts only send attempts against limit (skips are free)", async () => {
    const users = ["a", "b", "c", "d"].map((n) => fake.addUser({ email: `${n}@example.com` }))
    fake.addDelivery({ campaign: "oss-launch", email: "a@example.com", status: "sent", userId: users[0].id })
    fake.addDelivery({ campaign: "oss-launch", email: "b@example.com", status: "sending", userId: users[1].id })

    const report = await send({ limit: 1 })

    expect(calls().map((c) => c.payload.to)).toEqual(["c@example.com"])
    expect(report.outcomes.map((o) => o.result)).toEqual(["skipped_sent", "skipped_unknown", "sent"])

    const next = await send({ limit: 1 })
    expect(next.outcomes.at(-1)).toMatchObject({ email: "d@example.com", result: "sent" })
  })

  it("records a Resend 4xx { error } as failed with the error name only", async () => {
    fake.addUser({ email: "a@example.com" })
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "validation_error", message: "Invalid `to` field: a@example.com", statusCode: 422 },
    })

    const report = await send()

    expect(report.outcomes[0]).toMatchObject({ result: "failed", error: "validation_error" })
    expect(JSON.stringify(report)).not.toContain("Invalid `to`")
    expect(fake.deliveries[0]).toMatchObject({ status: "failed", error: "validation_error" })
  })

  it("keeps a thrown call as sending (unknown), name only, and a rerun does not mail again", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    sendMock.mockRejectedValueOnce(Object.assign(new Error("socket hang up for a@example.com"), { name: "FetchError" }))

    const report = await send()

    expect(report.outcomes).toEqual([{ userId: a.id, email: "a@example.com", result: "skipped_unknown", error: "FetchError" }])
    expect(JSON.stringify(report)).not.toContain("socket hang up")
    expect(fake.deliveries).toEqual([expect.objectContaining({ status: "sending", error: "FetchError", attempts: 1 })])
    const rerun = await send()
    expect(rerun.outcomes[0].result).toBe("skipped_unknown")
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["a 5xx", { name: "internal_server_error", message: "boom", statusCode: 500 }],
    ["no status (network)", { name: "application_error", message: "fetch failed", statusCode: null }],
    ["an absent status", { name: "application_error", message: "fetch failed" }],
    ["a 409 (idempotency key already used)", { name: "invalid_idempotent_request", message: "key reused", statusCode: 409 }],
  ])("keeps %s as sending (unknown)", async (_label, error) => {
    fake.addUser({ email: "a@example.com" })
    sendMock.mockResolvedValueOnce({ data: null, error })

    const report = await send()

    expect(report.outcomes[0]).toMatchObject({ result: "skipped_unknown", error: error.name })
    expect(fake.deliveries).toEqual([expect.objectContaining({ status: "sending", error: error.name })])
  })

  it("records a 429 as failed, and the next run retries it", async () => {
    fake.addUser({ email: "a@example.com" })
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "rate_limit_exceeded", message: "slow down", statusCode: 429 } })

    const first = await send()
    expect(first.outcomes[0]).toMatchObject({ result: "failed", error: "rate_limit_exceeded" })
    expect(fake.deliveries[0]).toMatchObject({ status: "failed", error: "rate_limit_exceeded" })

    const second = await send()
    expect(second.counts.sent).toBe(1)
    expect(fake.deliveries[0]).toMatchObject({ status: "sent", attempts: 2, error: null })
  })

  it("leaves the row sending when the step-5 log write fails, so a rerun skips it", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    fake.db.announcementDelivery.update.mockRejectedValueOnce(Object.assign(new Error("db down"), { code: "P1001" }))

    await expect(send()).rejects.toThrow("db down")
    expect(fake.deliveries).toEqual([expect.objectContaining({ status: "sending" })])

    const rerun = await send()
    expect(rerun.outcomes).toEqual([{ userId: a.id, email: "a@example.com", result: "skipped_unknown" }])
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it("treats a lost reservation as skipped_unknown and does not send", async () => {
    fake.addUser({ email: "a@example.com" })
    fake.db.announcementDelivery.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
    const report = await send()
    expect(sendMock).not.toHaveBeenCalled()
    expect(report.outcomes[0].result).toBe("skipped_unknown")
  })

  it("calls onOutcome for every outcome, in order", async () => {
    fake.addUser({ email: "a@example.com" })
    fake.addUser({ email: "b@example.com" })
    const seen: string[] = []
    await send({ onOutcome: (o) => seen.push(`${o.email}:${o.result}`) })
    expect(seen).toEqual(["a@example.com:sent", "b@example.com:sent"])
  })

  it("waits delayMs between Resend calls, before reserving the next row", async () => {
    vi.useFakeTimers()
    try {
      fake.addUser({ email: "a@example.com" })
      fake.addUser({ email: "b@example.com" })
      const run = runAnnouncement(CONTENT, { send: true, delayMs: 600, limit: 10 })
      await vi.advanceTimersByTimeAsync(0)
      expect(sendMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(599)
      expect(sendMock).toHaveBeenCalledTimes(1)
      // A run killed during the wait must not leave b stuck in `sending`.
      expect(fake.deliveries.map((d) => d.email)).toEqual(["a@example.com"])
      await vi.advanceTimersByTimeAsync(1)
      await run
      expect(sendMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["", "ab", "Has-Caps", "-leading", "bad slug", "a".repeat(65)])("throws on a bad campaign slug (%s)", async (campaign) => {
    await expect(runAnnouncement({ ...CONTENT, campaign }, { send: false })).rejects.toThrow(/campaign/i)
    expect(fake.db.user.findMany).not.toHaveBeenCalled()
  })

  it("rejects a non-positive limit", async () => {
    await expect(send({ limit: 0 })).rejects.toThrow(/limit/)
  })

  it("refuses a send without limit, before reading anything", async () => {
    fake.addUser({ email: "a@example.com" })
    await expect(runAnnouncement(CONTENT, { send: true, delayMs: 0 })).rejects.toThrow(
      "send requires limit (batches are approved one by one)"
    )
    expect(fake.db.user.findMany).not.toHaveBeenCalled()
    expect(sendMock).not.toHaveBeenCalled()
  })
})

describe("runAnnouncement — fresh recheck and fences", () => {
  it("re-reads the user after the wait: one who opts out during it is skipped", async () => {
    vi.useFakeTimers()
    try {
      fake.addUser({ email: "a@example.com" })
      const b = fake.addUser({ email: "b@example.com" })
      const run = runAnnouncement(CONTENT, { send: true, delayMs: 600, limit: 10 })
      await vi.advanceTimersByTimeAsync(0)
      expect(sendMock).toHaveBeenCalledTimes(1)
      fake.addSuppression({ userId: b.id })
      await vi.advanceTimersByTimeAsync(600)
      const report = await run
      expect(report.outcomes.map((o) => o.result)).toEqual(["sent", "skipped_suppressed"])
      expect(sendMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ["is deleted", (fake: FakeDb, id: string) => fake.users.splice(fake.users.findIndex((u) => u.id === id), 1)],
    ["is deactivated", (fake: FakeDb, id: string) => (fake.users.find((u) => u.id === id)!.isActive = false)],
    ["loses verification", (fake: FakeDb, id: string) => (fake.users.find((u) => u.id === id)!.emailVerified = null)],
    ["changes address", (fake: FakeDb, id: string) => (fake.users.find((u) => u.id === id)!.email = "b2@example.com")],
  ])("skips a recipient who %s mid-run and carries on", async (_label, mutate) => {
    const a = fake.addUser({ email: "a@example.com" })
    const b = fake.addUser({ email: "b@example.com" })
    const c = fake.addUser({ email: "c@example.com" })
    const original = fake.db.announcementDelivery.findUnique.getMockImplementation()!
    fake.db.announcementDelivery.findUnique.mockImplementation(async (arg) => {
      if ((arg.where as { campaign_email: { email: string } }).campaign_email.email === "b@example.com") mutate(fake, b.id)
      return original(arg)
    })

    const report = await send()

    expect(report.outcomes).toEqual([
      { userId: a.id, email: "a@example.com", result: "sent", resendId: "re_1" },
      { userId: b.id, email: "b@example.com", result: "skipped_suppressed" },
      { userId: c.id, email: "c@example.com", result: "sent", resendId: "re_2" },
    ])
    expect(calls().map((call) => call.payload.to)).toEqual(["a@example.com", "c@example.com"])
    expect(fake.deliveries.map((d) => d.email)).toEqual(["a@example.com", "c@example.com"])
  })

  it("skips a user deleted between the re-read and the reservation (P2003)", async () => {
    const a = fake.addUser({ email: "a@example.com" })
    const original = fake.db.user.findUnique.getMockImplementation()!
    fake.db.user.findUnique.mockImplementationOnce(async (arg) => {
      const row = await original(arg)
      fake.users.splice(0, 1)
      return row
    })

    const report = await send()

    expect(report.outcomes).toEqual([{ userId: a.id, email: "a@example.com", result: "skipped_suppressed" }])
    expect(sendMock).not.toHaveBeenCalled()
    expect(fake.deliveries).toEqual([])
  })

  it.each([
    ["sent", "skipped_sent"],
    ["sending", "skipped_unknown"],
  ])("fences a user whose %s row sits at an old address", async (status, result) => {
    const a = fake.addUser({ email: "new@example.com" })
    fake.addDelivery({ campaign: "oss-launch", email: "old@example.com", status, userId: a.id })

    const report = await send({ retryUnknown: true })

    expect(report.outcomes).toEqual([{ userId: a.id, email: "new@example.com", result }])
    expect(sendMock).not.toHaveBeenCalled()
    expect(fake.deliveries).toHaveLength(1)
  })

  it("does not fence on a failed row at an old address, or on another campaign", async () => {
    const a = fake.addUser({ email: "new@example.com" })
    fake.addDelivery({ campaign: "oss-launch", email: "old@example.com", status: "failed", userId: a.id })
    fake.addDelivery({ campaign: "other-one", email: "old@example.com", status: "sent", userId: a.id })

    const report = await send()

    expect(report.counts.sent).toBe(1)
    expect(calls().map((call) => call.payload.to)).toEqual(["new@example.com"])
  })

  it.each([
    ["failed", {}],
    ["sending", { retryUnknown: true }],
  ])("does not claim a %s row that changed between the read and the claim", async (status, opts) => {
    const a = fake.addUser({ email: "a@example.com" })
    const row = fake.addDelivery({ campaign: "oss-launch", email: "a@example.com", status, userId: a.id })
    const original = fake.db.announcementDelivery.findUnique.getMockImplementation()!
    fake.db.announcementDelivery.findUnique.mockImplementationOnce(async (arg) => {
      const read = await original(arg)
      // Another run touched the row after this read: status and attempts look the same.
      row.updatedAt = new Date(row.updatedAt.getTime() + 1000)
      return read
    })

    const report = await send(opts)

    expect(report.outcomes).toEqual([{ userId: a.id, email: "a@example.com", result: "skipped_unknown" }])
    expect(sendMock).not.toHaveBeenCalled()
    expect(fake.deliveries).toEqual([expect.objectContaining({ status, attempts: 1 })])
  })
})

describe("link preflight", () => {
  it("fetches the deployed confirm page with a freshly signed token, without following redirects", async () => {
    fake.addUser({ email: "a@example.com" })
    await send()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url.startsWith("https://app.example/unsubscribe?token=")).toBe(true)
    expect(verifyUnsubscribeToken(new URL(url).searchParams.get("token") ?? "")).toEqual({
      kind: "email",
      email: "preflight@invalid.example",
    })
    expect(init).toMatchObject({ redirect: "manual" })
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it.each(["http://app.example", "https://localhost:3000", "https://127.0.0.1", "https://0.0.0.0", "https://[::1]:3000"])(
    "refuses a base URL recipients cannot open (%s)",
    async (base) => {
      vi.stubEnv("NEXT_PUBLIC_APP_URL", base)
      fake.addUser({ email: "a@example.com" })
      await expect(send()).rejects.toThrow(new RegExp(`${base.replace(/[.[\]]/g, "\\$&")}.*NEXT_PUBLIC_APP_URL`))
      expect(fetchMock).not.toHaveBeenCalled()
      expect(sendMock).not.toHaveBeenCalled()
      expect(fake.deliveries).toEqual([])
    }
  )

  it.each([
    ["a redirect", () => new Response(null, { status: 307, headers: { location: "/unsubscribe?status=invalid" } })],
    ["the invalid-link page", () => new Response("<h1>This unsubscribe link is invalid</h1>", { status: 200 })],
    ["a 404", () => new Response("Not found", { status: 404 })],
  ])("refuses to send when the page answers with %s", async (_label, respond) => {
    fetchMock.mockImplementation(async () => respond())
    fake.addUser({ email: "a@example.com" })
    await expect(send()).rejects.toThrow(/AUTH_SECRET.*NEXT_PUBLIC_APP_URL/)
    expect(sendMock).not.toHaveBeenCalled()
    expect(fake.deliveries).toEqual([])
  })

  it("refuses to send when the page cannot be reached", async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError("fetch failed"), { name: "TypeError" }))
    fake.addUser({ email: "a@example.com" })
    await expect(send()).rejects.toThrow(/could not reach https:\/\/app\.example\/unsubscribe/)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it("is not run by a dry run", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000")
    fake.addUser({ email: "a@example.com" })
    const report = await runAnnouncement(CONTENT, { send: false })
    expect(report.counts.would_send).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("guards the test send too", async () => {
    fetchMock.mockImplementation(async () => new Response("nope", { status: 500 }))
    await expect(sendAnnouncementTest(CONTENT, "t@example.com")).rejects.toThrow(/Preflight failed/)
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000")
    await expect(sendAnnouncementTest(CONTENT, "t@example.com")).rejects.toThrow(/NEXT_PUBLIC_APP_URL/)
    expect(sendMock).not.toHaveBeenCalled()
  })
})

describe("sendAnnouncementTest", () => {
  it("prefixes [TEST], sends with the headers, writes no row and uses no idempotency key", async () => {
    const report = await sendAnnouncementTest(CONTENT, "Tester@Example.com")

    expect(report.mode).toBe("test")
    expect(report.outcomes).toEqual([{ userId: null, email: "tester@example.com", result: "sent", resendId: "re_1" }])
    const [call] = calls()
    expect(call.payload.subject).toBe("[TEST] Radaric is open source")
    expect(call.payload.to).toBe("tester@example.com")
    expect(call.payload.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
    expect(call.options).toBeUndefined()
    expect(fake.db.announcementDelivery.create).not.toHaveBeenCalled()
    expect(fake.deliveries).toEqual([])
    // A bare address gets an email-subject token.
    const token = new URL(/^<(.+)>$/.exec(call.payload.headers["List-Unsubscribe"])![1]).searchParams.get("token")!
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "email", email: "tester@example.com" })
  })

  it("uses the user's token when the test address belongs to a user", async () => {
    const owner = fake.addUser({ email: "Owner@Example.com" })
    await sendAnnouncementTest(CONTENT, "owner@example.com")
    const token = new URL(/^<(.+)>$/.exec(calls()[0].payload.headers["List-Unsubscribe"])![1]).searchParams.get("token")!
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "user", userId: owner.id })
  })

  it("refuses a suppressed address, by email or by its user", async () => {
    fake.addSuppression({ email: "gone@example.com" })
    await expect(sendAnnouncementTest(CONTENT, "Gone@example.com")).rejects.toThrow(/unsubscribed/)

    const owner = fake.addUser({ email: "owner@example.com" })
    fake.addSuppression({ userId: owner.id })
    await expect(sendAnnouncementTest(CONTENT, "owner@example.com")).rejects.toThrow(/unsubscribed/)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it("refuses something that is not an address", async () => {
    await expect(sendAnnouncementTest(CONTENT, "not-an-address")).rejects.toThrow(/email address/)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it("reports a Resend 4xx as failed, name only", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "invalid_from_address", message: "bad from x@y.z", statusCode: 422 } })
    const report = await sendAnnouncementTest(CONTENT, "t@example.com")
    expect(report.counts.failed).toBe(1)
    expect(report.outcomes[0].error).toBe("invalid_from_address")
  })

  it("reports a thrown call as skipped_unknown, name only", async () => {
    sendMock.mockRejectedValueOnce(Object.assign(new Error("socket hang up for t@example.com"), { name: "FetchError" }))
    const report = await sendAnnouncementTest(CONTENT, "t@example.com")
    expect(report.outcomes).toEqual([{ userId: null, email: "t@example.com", result: "skipped_unknown", error: "FetchError" }])
  })

  it("throws on a bad campaign slug", async () => {
    await expect(sendAnnouncementTest({ ...CONTENT, campaign: "X" }, "t@example.com")).rejects.toThrow(/campaign/i)
  })
})

describe("getCampaignStatus", () => {
  it("counts the campaign's rows by status", async () => {
    fake.addDelivery({ campaign: "oss-launch", email: "a@example.com", status: "sent" })
    fake.addDelivery({ campaign: "oss-launch", email: "b@example.com", status: "sent" })
    fake.addDelivery({ campaign: "oss-launch", email: "c@example.com", status: "failed" })
    fake.addDelivery({ campaign: "other-one", email: "a@example.com", status: "sending" })
    expect(await getCampaignStatus("oss-launch")).toEqual({ sending: 0, sent: 2, failed: 1 })
  })
})

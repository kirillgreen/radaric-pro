// @vitest-environment node

/**
 * Trial-ending banner — in the last two days of a trial (or a hand-granted
 * comp) the dashboard says when free access ends and links to billing, so the
 * day-8 redirect is never the first the user hears of it. Same two-day
 * threshold as the billing page's "ending" copy.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }))
vi.mock("@/lib/db", () => ({ db: { user: { findUnique: vi.fn() } } }))

import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { TrialNotice } from "@/components/billing/trial-notice"

const DAY_MS = 86_400_000
const NOW = Date.UTC(2026, 10, 29, 12)

function account(daysLeft: number | null, opts: { trial?: boolean; subscription?: unknown } = {}) {
  const until = daysLeft === null ? null : new Date(NOW + daysLeft * DAY_MS)
  // A signup trial is written in the same create as the account: until − 7 d.
  const createdAt = opts.trial === false || until === null
    ? new Date(NOW - 90 * DAY_MS)
    : new Date(until.getTime() - 7 * DAY_MS)
  return { complimentaryAccessUntil: until, createdAt, subscription: opts.subscription ?? null }
}

async function html() {
  const node = await TrialNotice()
  return node === null ? "" : renderToStaticMarkup(node)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: "u1", role: "USER" } } as never)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("TrialNotice", () => {
  it("shows the end date and a billing link at two days left", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(2) as never)
    const out = await html()
    expect(out).toContain("Your free trial ends December 1, 2026.")
    expect(out).toMatch(/href="\/settings\/billing"[^>]*>Choose a plan</)
    expect(out).toContain('role="status"')
  })

  it("shows at one day left", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(1) as never)
    expect(await html()).toContain("Your free trial ends November 30, 2026.")
  })

  it.each([3, 7])("stays hidden at %i days left", async (days) => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(days) as never)
    expect(await html()).toBe("")
  })

  it("words a hand-granted comp as complimentary access", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(2, { trial: false }) as never)
    expect(await html()).toContain("Your complimentary access ends December 1, 2026.")
  })

  it("stays hidden for an expired comp, no comp, or an active subscription", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(-1) as never)
    expect(await html()).toBe("")
    vi.mocked(db.user.findUnique).mockResolvedValue(account(null) as never)
    expect(await html()).toBe("")
    vi.mocked(db.user.findUnique).mockResolvedValue(
      account(2, {
        subscription: { status: "ACTIVE", currentPeriodEnd: new Date(NOW + 30 * DAY_MS), cancelAtPeriodEnd: false },
      }) as never
    )
    expect(await html()).toBe("")
  })

  it("stays hidden for ADMIN, a signed-out visitor and a self-hosted install", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(account(1) as never)
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1", role: "ADMIN" } } as never)
    expect(await html()).toBe("")
    vi.mocked(auth).mockResolvedValue(null as never)
    expect(await html()).toBe("")
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1", role: "USER" } } as never)
    vi.stubEnv("SELF_HOSTED", "true")
    expect(await html()).toBe("")
  })
})

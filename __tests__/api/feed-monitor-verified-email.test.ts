/**
 * PATCH /api/feeds/[id] starts a paid Parallel monitor when an INTEREST feed
 * is resumed or its query/cadence changes. Like every other AI-spend route it
 * needs a verified email (RAD-297): with a 7-day trial on every account, an
 * unverified signup would otherwise drive monitors for a week. Pausing and
 * plain edits stay open to unverified accounts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest, NextResponse } from "next/server"

vi.mock("@/lib/auth-utils", () => ({
  requireAuth: vi.fn(async () => ({ userId: "u-1", role: "USER" })),
  isErrorResponse: vi.fn((x) => x instanceof Response),
}))
vi.mock("@/lib/subscription", () => ({ requireActiveSubscription: vi.fn(async () => null) }))
vi.mock("@/lib/email-verification", () => ({ requireVerifiedEmail: vi.fn() }))
vi.mock("@/lib/db", () => ({
  db: {
    feed: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  },
}))
vi.mock("@/lib/parsers/interest", () => ({
  createParallelMonitor: vi.fn(async () => "mon-new"),
  deleteParallelMonitor: vi.fn(),
  buildWebhookUrl: vi.fn(() => "https://radaric.pro/api/webhooks/parallel"),
}))
vi.mock("@/lib/youtube", () => ({
  resolveYouTubeChannel: vi.fn(),
  YouTubeResolveError: class extends Error {},
}))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

import { db } from "@/lib/db"
import { requireVerifiedEmail } from "@/lib/email-verification"
import { createParallelMonitor, deleteParallelMonitor } from "@/lib/parsers/interest"
import { PATCH } from "@/app/api/feeds/[id]/route"

const FEED_ID = "feed-1"

function patch(body: unknown) {
  return PATCH(
    new NextRequest(`http://localhost/api/feeds/${FEED_ID}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: FEED_ID }) }
  )
}

function interestFeed(overrides: Record<string, unknown> = {}) {
  return {
    id: FEED_ID,
    userId: "u-1",
    type: "INTEREST",
    name: "AI news",
    url: "parallel://interest",
    isActive: false,
    hidden: false,
    parallelMonitorId: null,
    interestQuery: "AI design tools",
    interestCadence: "DAILY",
    ...overrides,
  }
}

const unverified = NextResponse.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 403 })

beforeEach(() => {
  vi.clearAllMocks()
  // The route writes with a compare-and-swap updateMany (RAD-323).
  vi.mocked(db.feed.updateMany).mockResolvedValue({ count: 1 } as never)
  vi.mocked(db.feed.update).mockImplementation((async ({ data }: { data: object }) => ({
    ...interestFeed(),
    ...data,
  })) as never)
})

describe("Parallel monitor creation needs a verified email", () => {
  it("refuses to resume an INTEREST feed for an unverified account", async () => {
    vi.mocked(db.feed.findUnique).mockResolvedValue(interestFeed() as never)
    vi.mocked(requireVerifiedEmail).mockResolvedValue(unverified)
    const res = await patch({ isActive: true })
    expect(res.status).toBe(403)
    expect(createParallelMonitor).not.toHaveBeenCalled()
    expect(db.feed.update).not.toHaveBeenCalled()
  })

  it("refuses a query change on an active monitor for an unverified account", async () => {
    vi.mocked(db.feed.findUnique).mockResolvedValue(
      interestFeed({ isActive: true, parallelMonitorId: "mon-old" }) as never
    )
    vi.mocked(requireVerifiedEmail).mockResolvedValue(unverified)
    const res = await patch({ interestQuery: "something else" })
    expect(res.status).toBe(403)
    expect(createParallelMonitor).not.toHaveBeenCalled()
    // The old monitor stays: refusing must not leave the feed without one.
    expect(deleteParallelMonitor).not.toHaveBeenCalled()
  })

  it("resumes for a verified account (control)", async () => {
    vi.mocked(db.feed.findUnique).mockResolvedValue(interestFeed() as never)
    vi.mocked(requireVerifiedEmail).mockResolvedValue(null)
    const res = await patch({ isActive: true })
    expect(res.status).toBe(200)
    expect(createParallelMonitor).toHaveBeenCalledTimes(1)
  })

  it("lets an unverified account pause, which only deletes the monitor", async () => {
    vi.mocked(db.feed.findUnique).mockResolvedValue(
      interestFeed({ isActive: true, parallelMonitorId: "mon-old" }) as never
    )
    vi.mocked(requireVerifiedEmail).mockResolvedValue(unverified)
    const res = await patch({ isActive: false })
    expect(res.status).toBe(200)
    expect(deleteParallelMonitor).toHaveBeenCalledWith("mon-old")
  })
})

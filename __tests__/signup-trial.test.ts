/**
 * Signup trial — every NEW hosted account gets TRIAL_DAYS of complimentary
 * (Lite, no X) access, no card, written in the same create as the account.
 * Accounts that existed before the trial (never paid, never comped) get the
 * same week the first time they come back through a gate.
 *
 *   AC-1  credential sign-up → comp = now + 7 days, no cookie or ref needed
 *   AC-2  the first account (ADMIN) and a self-hosted install get no comp
 *   AC-3  an existing account signing in → no write
 *   AC-4  a new OAuth account → comp; an existing one → no write
 *   AC-5  a trial user who completed onboarding passes both gates, without X
 *   AC-6  a returning never-paid, never-comped account claims 7 days at the
 *         page gate and the API gate, with one guarded updateMany
 *   AC-7  an expired comp or any subscription row → no claim, paywall as before
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

const txMocks = vi.hoisted(() => ({ executeRaw: vi.fn(async () => 1) }))

vi.mock("@/lib/db", () => {
  const user = {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(async () => 1),
  }
  const $executeRaw = txMocks.executeRaw
  return {
    db: {
      user,
      userSettings: { findUnique: vi.fn(), upsert: vi.fn() },
      feed: { count: vi.fn() },
      subscription: { findUnique: vi.fn() },
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === "function" ? await (arg as (tx: unknown) => unknown)({ user, $executeRaw }) : arg
      ),
    },
  }
})

vi.mock("bcryptjs", () => ({
  default: { hash: vi.fn().mockResolvedValue("$2a$10$hashed"), compare: vi.fn().mockResolvedValue(true) },
}))

vi.mock("@/lib/auth", () => ({
  auth: Object.assign(vi.fn(), {}),
}))

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  }),
}))

import { db } from "@/lib/db"
import { auth } from "@/lib/auth"
import { POST as signup } from "@/app/api/auth/signup/route"
import { findOrCreateOAuthUser } from "@/lib/oauth-user"
import { signupTrialUntil } from "@/lib/comp-access"
import { requirePaidDashboardAccess } from "@/lib/paywall"
import { getTwitterEntitlement } from "@/lib/entitlements"
import { requireActiveSubscription } from "@/lib/subscription"
import { isLaunchTrialComp, TRIAL_DAYS } from "@/lib/trial"

const DAY_MS = 86_400_000
const mockUser = vi.mocked(db.user)

let ipCounter = 0
function signupRequest() {
  return new Request("http://localhost/api/auth/signup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // A fresh IP per request keeps the in-process rate limiter out of the way.
      "x-real-ip": `10.8.0.${++ipCounter}`,
    },
    body: JSON.stringify({ email: `new${ipCounter}@example.com`, password: "password123" }),
  })
}

function createdData(): { complimentaryAccessUntil?: Date | null; role?: string } {
  expect(mockUser.create).toHaveBeenCalledTimes(1)
  return (mockUser.create.mock.calls[0][0] as { data: { complimentaryAccessUntil?: Date | null; role?: string } })
    .data
}

function expectSevenDayComp() {
  const until = createdData().complimentaryAccessUntil
  expect(until).toBeInstanceOf(Date)
  const delta = (until as Date).getTime() - Date.now()
  expect(delta).toBeGreaterThan(TRIAL_DAYS * DAY_MS - 60_000)
  expect(delta).toBeLessThanOrEqual(TRIAL_DAYS * DAY_MS)
  // Written in the same create as the account — never a second write.
  expect(mockUser.update.mock.calls.some(([a]) => "complimentaryAccessUntil" in (a as { data: object }).data)).toBe(false)
  expect(mockUser.updateMany).not.toHaveBeenCalled()
}

function expectNoComp() {
  expect(createdData().complimentaryAccessUntil ?? null).toBeNull()
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUser.findUnique.mockReset()
  mockUser.findFirst.mockReset()
  mockUser.updateMany.mockReset()
  mockUser.create.mockResolvedValue({ id: "u-new", role: "USER", username: "new-abcd" } as never)
  mockUser.update.mockResolvedValue({} as never)
  mockUser.count.mockResolvedValue(1 as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("credential sign-up (AC-1, AC-2, AC-3)", () => {
  it("grants 7 days of comp to every new account, with no cookie", async () => {
    mockUser.findUnique.mockResolvedValueOnce(null as never)
    const res = await signup(signupRequest())
    expect(await res.json()).toMatchObject({ action: "signup" })
    expectSevenDayComp()
  })

  it("the result reads as the signup trial in billing and admin", async () => {
    mockUser.findUnique.mockResolvedValueOnce(null as never)
    await signup(signupRequest())
    const until = createdData().complimentaryAccessUntil as Date
    expect(isLaunchTrialComp({ createdAt: new Date(), complimentaryAccessUntil: until })).toBe(true)
  })

  it("grants nothing to the first account, which becomes ADMIN", async () => {
    mockUser.findUnique.mockResolvedValueOnce(null as never)
    mockUser.count.mockResolvedValue(0 as never)
    await signup(signupRequest())
    expect(createdData().role).toBe("ADMIN")
    expectNoComp()
  })

  it("grants nothing on a self-hosted install", async () => {
    vi.stubEnv("SELF_HOSTED", "true")
    vi.stubEnv("ALLOW_UNVERIFIED_SIGNUP", "1")
    mockUser.findUnique.mockResolvedValueOnce(null as never)
    await signup(signupRequest())
    expectNoComp()
  })

  it("writes nothing for an existing account signing in", async () => {
    mockUser.findUnique.mockResolvedValueOnce({ id: "u-old", passwordHash: "$2a$10$x" } as never)
    const res = await signup(signupRequest())
    expect(await res.json()).toEqual({ action: "signin" })
    expect(mockUser.create).not.toHaveBeenCalled()
    expect(mockUser.update).not.toHaveBeenCalled()
  })
})

describe("OAuth sign-up (AC-4)", () => {
  it("grants the trial to a new OAuth account", async () => {
    mockUser.findFirst.mockResolvedValue(null as never)
    const result = await findOrCreateOAuthUser({ email: "g@example.com", name: "G" })
    expect(result).toMatchObject({ status: "ok", account: { id: "u-new", created: true } })
    expectSevenDayComp()
  })

  it("writes nothing for an existing OAuth account", async () => {
    mockUser.findFirst.mockResolvedValue({
      id: "u-old", role: "USER", username: "old", passwordHash: null, emailVerified: new Date(),
    } as never)
    const result = await findOrCreateOAuthUser({ email: "g@example.com" })
    expect(result).toMatchObject({ status: "ok", account: { id: "u-old", created: false } })
    expect(mockUser.create).not.toHaveBeenCalled()
    expect(mockUser.update).not.toHaveBeenCalled()
  })
})

describe("isLaunchTrialComp", () => {
  const MIN_MS = 60_000
  const CREATED = new Date("2026-10-22T12:00:00Z")
  const TRIAL_MS = TRIAL_DAYS * DAY_MS
  const after = (ms: number) => new Date(CREATED.getTime() + ms)
  const check = (until: Date | null) => isLaunchTrialComp({ createdAt: CREATED, complimentaryAccessUntil: until })

  it("matches the grant account creation writes", () => {
    expect(check(after(TRIAL_MS))).toBe(true)
    expect(check(signupTrialUntil("USER", CREATED.getTime()))).toBe(true)
  })

  it("is inclusive at ±10 minutes and false one millisecond beyond", () => {
    expect(check(after(TRIAL_MS + 10 * MIN_MS))).toBe(true)
    expect(check(after(TRIAL_MS - 10 * MIN_MS))).toBe(true)
    expect(check(after(TRIAL_MS + 10 * MIN_MS + 1))).toBe(false)
    expect(check(after(TRIAL_MS - 10 * MIN_MS - 1))).toBe(false)
  })

  it("is false without a comp", () => {
    expect(check(null)).toBe(false)
  })

  it("is false for manual comps: a longer grant, or 7 days granted later", () => {
    expect(check(after(30 * DAY_MS))).toBe(false)
    expect(check(after(14 * DAY_MS))).toBe(false)
    // An admin extend (+7 days) on a running trial makes it a manual comp.
    expect(check(after(2 * TRIAL_MS))).toBe(false)
  })

  it("is false for a week a pre-trial account claimed on its return", () => {
    const old = new Date(Date.now() - 90 * DAY_MS)
    expect(isLaunchTrialComp({ createdAt: old, complimentaryAccessUntil: new Date(Date.now() + TRIAL_MS) })).toBe(false)
  })
})

describe("signupTrialUntil", () => {
  const now = Date.UTC(2026, 10, 29, 12)

  it("is exactly TRIAL_DAYS from now for a USER", () => {
    expect(signupTrialUntil("USER", now)?.getTime()).toBe(now + 7 * DAY_MS)
  })

  it("is null for ADMIN and on a self-hosted install", () => {
    expect(signupTrialUntil("ADMIN", now)).toBeNull()
    vi.stubEnv("SELF_HOSTED", "true")
    expect(signupTrialUntil("USER", now)).toBeNull()
  })
})

describe("a trial user passes both gates without X (AC-5)", () => {
  const NOW = Date.now()

  function trialRow() {
    return {
      id: "u-new",
      role: "USER",
      isActive: true,
      complimentaryAccessUntil: new Date(NOW + TRIAL_DAYS * DAY_MS),
      createdAt: new Date(NOW - 60_000),
      userSettings: { onboardingCompleted: true },
      subscription: null,
    }
  }

  it("lets a trial user who just completed onboarding through, not to billing", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: "u-new", role: "USER" } } as never)
    vi.mocked(db.userSettings.findUnique).mockResolvedValue({ onboardingCompleted: false } as never)
    vi.mocked(db.feed.count).mockResolvedValue(3 as never)
    vi.mocked(db.subscription.findUnique).mockResolvedValue(null as never)
    mockUser.findUnique.mockResolvedValue(trialRow() as never)
    await expect(requirePaidDashboardAccess()).resolves.toEqual({ userId: "u-new", role: "USER" })
    expect(mockUser.updateMany).not.toHaveBeenCalled()
  })

  it("passes the API gate that guards the AI routes", async () => {
    mockUser.findUnique.mockResolvedValue(trialRow() as never)
    await expect(requireActiveSubscription("u-new", "USER")).resolves.toBeNull()
  })

  it("carries no X entitlement — the trial is Lite", async () => {
    mockUser.findUnique.mockResolvedValue(trialRow() as never)
    await expect(getTwitterEntitlement("u-new", "USER")).resolves.toMatchObject({ includesTwitter: false })
  })
})

describe("returning accounts from before the trial (AC-6, AC-7)", () => {
  const OLD = new Date(Date.UTC(2026, 5, 1))

  function pageGate(row: { complimentaryAccessUntil: Date | null }, subscription: unknown) {
    vi.mocked(auth).mockResolvedValue({ user: { id: "u-old", role: "USER" } } as never)
    vi.mocked(db.userSettings.findUnique).mockResolvedValue({ onboardingCompleted: true } as never)
    vi.mocked(db.subscription.findUnique).mockResolvedValue(subscription as never)
    mockUser.findUnique.mockResolvedValue({ ...row, createdAt: OLD } as never)
  }

  function expectGuardedClaim() {
    expect(mockUser.updateMany).toHaveBeenCalledTimes(1)
    const arg = mockUser.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>
      data: { complimentaryAccessUntil: Date }
    }
    // The guard lives in the write itself, so two tabs can't stack two weeks
    // and a row that changed since the read is left alone.
    expect(arg.where).toMatchObject({
      id: "u-old",
      role: "USER",
      isActive: true,
      complimentaryAccessUntil: null,
      subscription: { is: null },
    })
    const delta = arg.data.complimentaryAccessUntil.getTime() - Date.now()
    expect(delta).toBeGreaterThan(TRIAL_DAYS * DAY_MS - 60_000)
    expect(delta).toBeLessThanOrEqual(TRIAL_DAYS * DAY_MS)
  }

  it("page gate: a never-paid, never-comped account claims the week and gets in", async () => {
    pageGate({ complimentaryAccessUntil: null }, null)
    mockUser.updateMany.mockResolvedValue({ count: 1 } as never)
    await expect(requirePaidDashboardAccess()).resolves.toEqual({ userId: "u-old", role: "USER" })
    expectGuardedClaim()
  })

  it("page gate: a claim that matched nothing and left no live comp goes to billing", async () => {
    pageGate({ complimentaryAccessUntil: null }, null)
    mockUser.updateMany.mockResolvedValue({ count: 0 } as never)
    await expect(requirePaidDashboardAccess()).rejects.toThrow("NEXT_REDIRECT:/settings/billing")
  })

  it("page gate: losing the race to a concurrent claim still lets the user in", async () => {
    pageGate({ complimentaryAccessUntil: null }, null)
    mockUser.updateMany.mockResolvedValue({ count: 0 } as never)
    // The gate's own read saw no comp; the re-read after the lost write sees
    // the week the other tab just claimed.
    mockUser.findUnique
      .mockResolvedValueOnce({ complimentaryAccessUntil: null, createdAt: OLD } as never)
      .mockResolvedValueOnce({ complimentaryAccessUntil: new Date(Date.now() + TRIAL_DAYS * DAY_MS) } as never)
    await expect(requirePaidDashboardAccess()).resolves.toEqual({ userId: "u-old", role: "USER" })
  })

  it("page gate: an expired comp gets no second trial", async () => {
    pageGate({ complimentaryAccessUntil: new Date(Date.now() - DAY_MS) }, null)
    await expect(requirePaidDashboardAccess()).rejects.toThrow("NEXT_REDIRECT:/settings/billing")
    expect(mockUser.updateMany).not.toHaveBeenCalled()
  })

  it("page gate: a lapsed subscriber gets no trial", async () => {
    pageGate(
      { complimentaryAccessUntil: null },
      { status: "CANCELED", currentPeriodEnd: new Date(Date.now() - DAY_MS), cancelAtPeriodEnd: false }
    )
    await expect(requirePaidDashboardAccess()).rejects.toThrow("NEXT_REDIRECT:/settings/billing")
    expect(mockUser.updateMany).not.toHaveBeenCalled()
  })

  function apiRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "u-old",
      role: "USER",
      isActive: true,
      complimentaryAccessUntil: null,
      createdAt: OLD,
      userSettings: { onboardingCompleted: true },
      subscription: null,
      ...overrides,
    }
  }

  it("API gate: a never-paid, never-comped account claims the week and passes", async () => {
    mockUser.findUnique.mockResolvedValue(apiRow() as never)
    mockUser.updateMany.mockResolvedValue({ count: 1 } as never)
    await expect(requireActiveSubscription("u-old", "USER")).resolves.toBeNull()
    expectGuardedClaim()
  })

  it("API gate: an account that never finished onboarding claims it too", async () => {
    mockUser.findUnique.mockResolvedValue(apiRow({ userSettings: { onboardingCompleted: false } }) as never)
    mockUser.updateMany.mockResolvedValue({ count: 1 } as never)
    await expect(requireActiveSubscription("u-old", "USER")).resolves.toBeNull()
  })

  it("API gate: an expired comp answers 402 with no claim", async () => {
    mockUser.findUnique.mockResolvedValue(
      apiRow({ complimentaryAccessUntil: new Date(Date.now() - DAY_MS) }) as never
    )
    const res = await requireActiveSubscription("u-old", "USER")
    expect(res?.status).toBe(402)
    expect(mockUser.updateMany).not.toHaveBeenCalled()
  })

  it("API gate: a lapsed subscriber answers 402 with no claim", async () => {
    mockUser.findUnique.mockResolvedValue(
      apiRow({
        subscription: { status: "CANCELED", currentPeriodEnd: new Date(Date.now() - DAY_MS), cancelAtPeriodEnd: false },
      }) as never
    )
    const res = await requireActiveSubscription("u-old", "USER")
    expect(res?.status).toBe(402)
    expect(mockUser.updateMany).not.toHaveBeenCalled()
  })
})

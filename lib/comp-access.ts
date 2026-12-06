// Complimentary (time-limited free) access — the single write path for the
// `User.complimentaryAccessUntil` grant, used by the admin API route so every
// grant goes through the same validation + math. Account creation writes the
// signup trial with the same math (signupTrialUntil) inside its create, and a
// returning pre-trial account claims it once (claimReturningTrial).
//
// Comp = Lite tier: it grants base access (read by hasActiveAccess) but never
// Twitter/X — that restriction is enforced in lib/entitlements.ts.
import { db } from "@/lib/db"
import { isSelfHosted } from "@/lib/self-hosted"
import { TRIAL_DAYS } from "@/lib/trial"

// Upper bound on a single grant. A hand-granted trial should never exceed a
// year; the cap turns a fat-fingered "36500" into a rejected request.
export const COMP_MAX_DAYS = 365

const DAY_MS = 86_400_000

/** The target user does not exist. Maps to HTTP 404. */
export class CompUserNotFoundError extends Error {
  constructor(userId: string) {
    super(`No user with id ${userId}`)
    this.name = "CompUserNotFoundError"
  }
}

/** `days` failed validation. Maps to HTTP 400. */
export class CompValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CompValidationError"
  }
}

function isRecordNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === "P2025"
  )
}

/**
 * Grant / extend / revoke complimentary access.
 *
 * - `days = null` → revoke: the grant ends now. Never cleared to null, which
 *   means "never comped" and would let claimReturningTrial hand the account
 *   a fresh signup trial.
 * - `days = N`    → set the expiry to `max(now, existing) + N days`. Basing off
 *   `max(now, existing)` means "extend" on a still-active grant ADDS to the
 *   remaining time (never shortens it), while a fresh grant starts from now.
 *
 * The expiry is always computed server-side from `days` — callers never pass a
 * raw date, so a skewed/hostile clock can't mint a far-future grant.
 *
 * Returns the new expiry (now, when revoked).
 * Throws {@link CompValidationError} (bad `days`) or {@link CompUserNotFoundError}.
 */
export async function setComplimentaryAccess(
  userId: string,
  days: number | null
): Promise<Date> {
  if (!userId) throw new CompValidationError("userId is required")

  if (days !== null) {
    if (typeof days !== "number" || !Number.isInteger(days)) {
      throw new CompValidationError("days must be an integer or null")
    }
    if (days <= 0 || days > COMP_MAX_DAYS) {
      throw new CompValidationError(`days must be between 1 and ${COMP_MAX_DAYS}`)
    }
  }

  // Revoke ends the grant now (see above): never null.
  let until: Date = new Date()

  if (days !== null) {
    // Read the current grant so an extend can build on remaining time. This also
    // surfaces a missing user before we attempt the write.
    const existing = await db.user.findUnique({
      where: { id: userId },
      select: { complimentaryAccessUntil: true },
    })
    if (!existing) throw new CompUserNotFoundError(userId)

    until = compUntil(days, existing.complimentaryAccessUntil)
  }

  try {
    await db.user.update({
      where: { id: userId },
      data: { complimentaryAccessUntil: until },
    })
  } catch (err) {
    if (isRecordNotFound(err)) throw new CompUserNotFoundError(userId)
    throw err
  }

  return until
}

/**
 * The expiry a grant of `days` produces on top of an existing one: from
 * `max(now, existing)`, so an extend adds to the remaining time and a fresh
 * grant starts from now. The one formula every comp write uses.
 */
export function compUntil(days: number, existing: Date | null, now: number = Date.now()): Date {
  return new Date(Math.max(now, existing?.getTime() ?? 0) + days * DAY_MS)
}

/**
 * The signup-trial expiry for an account being created with `role`, or null.
 * Written in the same `user.create` as the account, so an account can never
 * commit without the trial it was promised (a separate update could fail after
 * the account exists). Null for the first account (ADMIN) and on a self-hosted
 * install, whose gates are open anyway.
 */
export function signupTrialUntil(role: "ADMIN" | "USER", now: number = Date.now()): Date | null {
  if (role === "ADMIN" || isSelfHosted()) return null
  return compUntil(TRIAL_DAYS, null, now)
}

/**
 * The trial for an account created before every signup got one: a USER that
 * never paid (no subscription row) and never had a comp claims TRIAL_DAYS from
 * now, the first time a gate turns it away. Lazy on purpose: granting every
 * dormant account at deploy would let the monitor reconcile revive their paid
 * Parallel monitors for people who never come back.
 *
 * The eligibility guard lives in the `updateMany` itself, so two concurrent
 * requests can't stack two weeks and a row that changed since the caller read
 * it is left alone. Returns the live expiry (this claim's, or a concurrent
 * one's), or null when the account has no live comp.
 */
export async function claimReturningTrial(userId: string, now: number = Date.now()): Promise<Date | null> {
  const until = compUntil(TRIAL_DAYS, null, now)
  const { count } = await db.user.updateMany({
    where: {
      id: userId,
      role: "USER",
      isActive: true,
      complimentaryAccessUntil: null,
      subscription: { is: null },
    },
    data: { complimentaryAccessUntil: until },
  })
  if (count === 1) return until
  // Matched nothing: a concurrent request may have claimed it a moment ago.
  // Re-read so the losing tab is let in on that week, not sent to billing.
  const row = await db.user.findUnique({ where: { id: userId }, select: { complimentaryAccessUntil: true } })
  const current = row?.complimentaryAccessUntil ?? null
  return current && current.getTime() > now ? current : null
}

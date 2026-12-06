// Signup trial: every new hosted account gets TRIAL_DAYS of complimentary
// (Lite, no X) access, no card, written as `complimentaryAccessUntil` in the
// same `user.create` as the account (signupTrialUntil in lib/comp-access.ts).
// An account from before the trial claims the same week the first time it
// comes back through a gate (claimReturningTrial). Self-hosted installs and
// the first (ADMIN) account get none: their gates are open already.
//
// Client-safe: billing-section (a client component) imports from here.
export const TRIAL_DAYS = 7

// "Ending" copy and the dashboard banner start at this many days left, for a
// trial and a hand-granted comp alike. Wider, and a week-long grant would read
// as ending from day one.
export const COMP_ENDING_DAYS = 2

const DAY_MS = 86_400_000
// The grant is written in the same `user.create` as the account, so its gap to
// createdAt is TRIAL_DAYS almost to the millisecond; ten minutes covers a slow
// transaction (the first-user advisory lock) and nothing a person types.
const LAUNCH_TRIAL_TOLERANCE_MS = 10 * 60_000
// Every trial length a signup has ever been granted. Append (never replace)
// when TRIAL_DAYS changes, or past trials silently read as manual comps.
const LAUNCH_TRIAL_DAYS_HISTORY: readonly number[] = [7]

/** Whole days left on a live grant, never below 1; 0 once it has ended. */
export function compDaysLeft(untilMs: number, nowMs: number): number {
  return untilMs > nowMs ? Math.max(1, Math.ceil((untilMs - nowMs) / DAY_MS)) : 0
}

/**
 * Whether a comp is the signup trial rather than a hand grant: the expiry
 * sits TRIAL_DAYS after the account's creation, within
 * LAUNCH_TRIAL_TOLERANCE_MS. No schema column records it. A manual comp never
 * matches unless an admin grants exactly TRIAL_DAYS within ten minutes of
 * sign-up, and an admin extend on a trial turns it into a manual comp. A week
 * claimed by a returning pre-trial account (claimReturningTrial) does not
 * match either and reads as complimentary access.
 */
export function isLaunchTrialComp(account: {
  createdAt: Date
  complimentaryAccessUntil: Date | null
}): boolean {
  if (!account.complimentaryAccessUntil) return false
  const gap = account.complimentaryAccessUntil.getTime() - account.createdAt.getTime()
  return LAUNCH_TRIAL_DAYS_HISTORY.some((days) => Math.abs(gap - days * DAY_MS) <= LAUNCH_TRIAL_TOLERANCE_MS)
}

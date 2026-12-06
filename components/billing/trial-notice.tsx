import Link from "next/link"
import { Timer } from "lucide-react"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { isSelfHosted } from "@/lib/self-hosted"
import { hasActiveAccess } from "@/lib/subscription"
import { COMP_ENDING_DAYS, compDaysLeft, isLaunchTrialComp } from "@/lib/trial"

function formatDate(date: Date): string {
  return date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })
}

/**
 * Dashboard banner for the last COMP_ENDING_DAYS of free access (the signup
 * trial or a hand-granted comp), so the day-8 redirect to billing is never the
 * first the user hears of it. Same threshold as the billing page's "ending"
 * copy. Hidden for ADMIN, self-hosted installs, signed-out visitors and anyone
 * whose paid subscription already grants access.
 */
export async function TrialNotice() {
  if (isSelfHosted()) return null
  const session = await auth()
  const userId = session?.user?.id
  if (!userId || session?.user?.role === "ADMIN") return null

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      complimentaryAccessUntil: true,
      createdAt: true,
      subscription: { select: { status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true } },
    },
  })
  const until = user?.complimentaryAccessUntil
  if (!user || !until) return null

  const now = new Date()
  const daysLeft = compDaysLeft(until.getTime(), now.getTime())
  if (daysLeft === 0 || daysLeft > COMP_ENDING_DAYS) return null

  const paid = hasActiveAccess({
    role: "USER",
    onboardingCompleted: true,
    subscription: user.subscription,
    complimentaryAccessUntil: null,
    accountCreatedAt: user.createdAt,
    now,
  })
  if (paid) return null

  const what = isLaunchTrialComp(user) ? "Your free trial" : "Your complimentary access"
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline bg-primary-subtle px-4 py-2.5 text-primary-subtle-foreground"
    >
      <p className="flex items-center gap-2 text-sm">
        <Timer className="h-4 w-4 shrink-0" aria-hidden />
        {`${what} ends ${formatDate(until)}.`}
      </p>
      <Link href="/settings/billing" className="text-sm font-medium link">
        Choose a plan
      </Link>
    </div>
  )
}

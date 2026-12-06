// Announcement suppression list (RAD-444).
//
// A row in `email_suppressions` is an opt-out; the app never deletes one. A user
// is suppressed by their user id or by their address (rows store it
// normalized), so an unsubscribe survives an address change and a bare-address
// unsubscribe still covers the account that later uses it. Only account mail
// (verification, password reset) ignores this list; it gates announcements.
import { db } from "@/lib/db"
import { normalizeEmail, type UnsubscribeSubject } from "@/lib/unsubscribe-token"

export { normalizeEmail }

export const ANNOUNCEMENTS_LIST = "announcements"

type UnsubscribeReason = "unsubscribe" | "one_click" | "manual"

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002"
}

/**
 * Record an opt-out. Idempotent: a repeat is success, and the first row (with
 * its timestamp and reason) is kept. A racing duplicate on a user id hits the
 * (list, user_id) unique key and is success; for a bare address nothing is
 * unique, so two racing requests can leave two rows, which suppress the same. An unsubscribe for an
 * account that no longer exists is a no-op — the caller still reports success.
 */
export async function recordUnsubscribe(subject: UnsubscribeSubject, reason: UnsubscribeReason): Promise<void> {
  try {
    if (subject.kind === "user") {
      const user = await db.user.findUnique({ where: { id: subject.userId }, select: { id: true, email: true } })
      if (!user) return
      await db.emailSuppression.upsert({
        where: { list_userId: { list: ANNOUNCEMENTS_LIST, userId: user.id } },
        create: {
          list: ANNOUNCEMENTS_LIST,
          userId: user.id,
          email: user.email ? normalizeEmail(user.email) : null,
          reason,
        },
        update: {},
      })
      return
    }
    const email = normalizeEmail(subject.email)
    if (!email) return
    const existing = await db.emailSuppression.findFirst({
      where: { list: ANNOUNCEMENTS_LIST, email },
      select: { id: true },
    })
    if (existing) return
    await db.emailSuppression.create({ data: { list: ANNOUNCEMENTS_LIST, email, reason } })
  } catch (err) {
    if (isUniqueViolation(err)) return
    throw err
  }
}

/**
 * Whether announcements must skip this recipient: a row on the user id or on
 * the normalized address. `id` may be null for an address with no account.
 */
export async function isSuppressed(user: { id: string | null; email: string | null }): Promise<boolean> {
  const or: Array<{ userId: string } | { email: string }> = []
  if (user.id) or.push({ userId: user.id })
  const email = user.email ? normalizeEmail(user.email) : ""
  if (email) or.push({ email })
  if (or.length === 0) return false
  const row = await db.emailSuppression.findFirst({
    where: { list: ANNOUNCEMENTS_LIST, OR: or },
    select: { id: true },
  })
  return row !== null
}

/**
 * Everyone an announcement may go to: active users with a verified address and
 * no suppression by id or (case-insensitive) address, oldest first so batches
 * are stable. Unverified credential accounts are left out on purpose — an
 * address nobody confirmed bounces, and bounces hurt the sending domain.
 */
export async function getAnnouncementRecipients(): Promise<Array<{ id: string; email: string }>> {
  const [users, suppressedRows] = await Promise.all([
    db.user.findMany({
      where: {
        email: { not: null },
        isActive: true,
        emailVerified: { not: null },
        emailSuppressions: { none: { list: ANNOUNCEMENTS_LIST } },
      },
      select: { id: true, email: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    db.emailSuppression.findMany({
      where: { list: ANNOUNCEMENTS_LIST, email: { not: null } },
      select: { email: true },
    }),
  ])
  const suppressedEmails = new Set(suppressedRows.map((row) => normalizeEmail(row.email ?? "")))
  const recipients: Array<{ id: string; email: string }> = []
  for (const user of users) {
    const email = normalizeEmail(user.email ?? "")
    if (!email || suppressedEmails.has(email)) continue
    recipients.push({ id: user.id, email })
  }
  return recipients
}

// Announcement sends (RAD-444) — the plumbing the release system calls, first
// as a test send, then as batches approved one by one. Nothing here runs on its
// own; nothing sends unless the caller says `send: true`, and a send must be
// sized with `limit`.
//
// Safety properties:
//  - before any real send, a preflight proves the unsubscribe links work: the
//    base URL is public https, and the deployed /unsubscribe page accepts a
//    token signed here (same secret, same site);
//  - every mail carries a footer unsubscribe link and RFC 8058 List-Unsubscribe
//    headers (a one-click POST endpoint);
//  - right before each send the recipient is read again: gone, inactive,
//    unverified, suppressed or a changed address means skip;
//  - `announcement_deliveries` is the idempotency fence: a row is reserved as
//    `sending` before the API call, so a rerun never mails a recipient twice —
//    keyed by address, and also by user, so an address change after delivery
//    does not mail the same person again. A row stays `sending` whenever the
//    outcome is unknown (Resend 5xx or no status, a thrown call, a process that
//    died before the log update): the mail may have left, so it is skipped
//    unless the caller opts into `retryUnknown`. A 4xx (429 included) is
//    `failed` and retried by the next run. Claims of an existing row are
//    compare-and-swap on (status, updatedAt, attempts). Resend's idempotency
//    key covers retries within its own window on top of that;
//  - raw Resend error messages are never logged or stored (they can carry the
//    address); only the error name is kept.
import { Resend } from "resend"
import { db } from "@/lib/db"
import { getAppBaseUrl, getEmailFrom } from "@/lib/email-sender"
import { getAnnouncementRecipients, isSuppressed, normalizeEmail } from "@/lib/email-suppression"
import {
  buildOneClickUnsubscribeUrl,
  buildUnsubscribeUrl,
  createUnsubscribeToken,
  UNSUBSCRIBE_CONFIRM_HEADING,
  type UnsubscribeSubject,
} from "@/lib/unsubscribe-token"

export type AnnouncementContent = {
  campaign: string // slug, /^[a-z0-9][a-z0-9-]{2,63}$/ — otherwise throw
  subject: string // non-empty
  text: string // plain-text body, required
  html?: string // optional HTML body
  from?: string // default getEmailFrom()
  replyTo?: string
}
export type DeliveryOutcome = {
  userId: string | null
  email: string
  result: "sent" | "failed" | "skipped_suppressed" | "skipped_sent" | "skipped_unknown" | "would_send"
  resendId?: string
  error?: string
}
export type SendReport = {
  campaign: string
  mode: "dry-run" | "send" | "test"
  eligible: number
  outcomes: DeliveryOutcome[]
  counts: Record<DeliveryOutcome["result"], number>
}

/**
 * An error raised by this module whose message is safe to print as is: it
 * names configuration or arguments, never an address or a provider message.
 */
export class AnnouncementError extends Error {
  override name = "AnnouncementError"
}

const CAMPAIGN_SLUG = /^[a-z0-9][a-z0-9-]{2,63}$/
const PLACEHOLDER = "{{unsubscribe_url}}"
const DEFAULT_DELAY_MS = 600
// Deliberately loose: Resend validates for real; this only catches a typo or a
// missing argument before anything is sent.
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// The preflight's token subject: a reserved .invalid address nobody owns. The
// page only reads, so fetching it writes nothing.
const PREFLIGHT_SUBJECT: UnsubscribeSubject = { kind: "email", email: "preflight@invalid.example" }
export const CONFIRM_HEADING = UNSUBSCRIBE_CONFIRM_HEADING
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"])

function assertCampaign(campaign: string): void {
  if (typeof campaign !== "string" || !CAMPAIGN_SLUG.test(campaign)) {
    throw new AnnouncementError(
      `Invalid campaign slug "${campaign}": 3-64 chars of a-z, 0-9 and "-", starting with a letter or digit`
    )
  }
}

function assertContent(content: AnnouncementContent): void {
  assertCampaign(content.campaign)
  if (!content.subject?.trim()) throw new AnnouncementError("Announcement subject is required")
  if (!content.text?.trim()) throw new AnnouncementError("Announcement text body is required")
}

function assertTransport(): void {
  if (!process.env.RESEND_API_KEY?.trim()) {
    throw new AnnouncementError("RESEND_API_KEY is not set: a real send needs the mail transport (a dry run does not)")
  }
}

/** Unsubscribe links need a signing secret; say so plainly instead of failing at the first recipient. */
function assertSigningSecret(): void {
  try {
    createUnsubscribeToken(PREFLIGHT_SUBJECT)
  } catch {
    throw new AnnouncementError("Unsubscribe links need UNSUBSCRIBE_SECRET, AUTH_SECRET or NEXTAUTH_SECRET to be set")
  }
}

function errorName(err: unknown): string {
  return err instanceof Error && err.name ? err.name : "UnknownError"
}

/**
 * Prove a recipient could use the unsubscribe link before anything is sent:
 * the base URL is public https, and the deployed page accepts a token signed
 * with this process's secret. A GET of the page reads only.
 */
export async function assertLinksResolve(): Promise<void> {
  const base = getAppBaseUrl()
  let host = ""
  let protocol = ""
  try {
    const url = new URL(base)
    host = url.hostname.replace(/^\[(.*)\]$/, "$1")
    protocol = url.protocol
  } catch {
    // Reported below with the same advice.
  }
  if (protocol !== "https:" || LOCAL_HOSTS.has(host)) {
    throw new AnnouncementError(
      `Unsubscribe links would point at ${base}, which recipients cannot open. Set NEXT_PUBLIC_APP_URL to the public https origin of the app.`
    )
  }

  const pageUrl = buildUnsubscribeUrl(createUnsubscribeToken(PREFLIGHT_SUBJECT))
  let status: number
  let body = ""
  try {
    const res = await fetch(pageUrl, { redirect: "manual", cache: "no-store" })
    status = res.status
    if (status === 200) body = await res.text()
  } catch (err) {
    throw new AnnouncementError(
      `Preflight could not reach ${base}/unsubscribe (${errorName(err)}). Check NEXT_PUBLIC_APP_URL and that the app is deployed.`
    )
  }
  if (status !== 200 || !body.includes(CONFIRM_HEADING)) {
    throw new AnnouncementError(
      `Preflight failed: ${base}/unsubscribe answered ${status} without the confirmation page for a freshly signed token. ` +
        "Likely cause: this environment's UNSUBSCRIBE_SECRET/AUTH_SECRET differs from the deployed app's, or NEXT_PUBLIC_APP_URL points at the wrong site."
    )
  }
}

function emptyCounts(): SendReport["counts"] {
  return { sent: 0, failed: 0, skipped_suppressed: 0, skipped_sent: 0, skipped_unknown: 0, would_send: 0 }
}

function prismaCode(err: unknown): unknown {
  return typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/**
 * Subject, bodies and headers for one recipient. A `{{unsubscribe_url}}` in a
 * body is replaced with the page URL and suppresses that body's footer (the
 * author placed the link); otherwise the footer is appended.
 */
export function renderAnnouncement(
  content: AnnouncementContent,
  unsubscribeToken: string
): { subject: string; text: string; html?: string; headers: Record<string, string> } {
  const pageUrl = buildUnsubscribeUrl(unsubscribeToken)
  const oneClickUrl = buildOneClickUnsubscribeUrl(unsubscribeToken)

  const text = content.text.includes(PLACEHOLDER)
    ? content.text.split(PLACEHOLDER).join(pageUrl)
    : `${content.text}\n\n--\nYou're receiving this because you have a Radaric account.\nUnsubscribe from announcements: ${pageUrl}`

  let html: string | undefined
  if (content.html) {
    const href = escapeHtml(pageUrl)
    if (content.html.includes(PLACEHOLDER)) {
      html = content.html.split(PLACEHOLDER).join(href)
    } else {
      const footer = `<p style="color:#6b7280;font-size:12px">You're receiving this because you have a Radaric account. <a href="${href}">Unsubscribe from announcements</a>.</p>`
      const bodyEnd = content.html.toLowerCase().lastIndexOf("</body>")
      html = bodyEnd === -1 ? content.html + footer : content.html.slice(0, bodyEnd) + footer + content.html.slice(bodyEnd)
    }
  }

  return {
    subject: content.subject,
    text,
    ...(html !== undefined ? { html } : {}),
    headers: {
      "List-Unsubscribe": `<${oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  }
}

type Rendered = ReturnType<typeof renderAnnouncement>

type DeliverResult =
  | { kind: "sent"; id?: string }
  | { kind: "failed"; error: string }
  // The mail may have left: 5xx, no status code, or a thrown call.
  | { kind: "unknown"; error: string }

/** One Resend call. Never throws; reports the error NAME only. */
async function deliver(
  resend: Resend,
  from: string,
  to: string,
  rendered: Rendered,
  replyTo: string | undefined,
  idempotencyKey?: string
): Promise<DeliverResult> {
  try {
    const { data, error } = await resend.emails.send(
      {
        from,
        to,
        subject: rendered.subject,
        text: rendered.text,
        ...(rendered.html !== undefined ? { html: rendered.html } : {}),
        ...(replyTo ? { replyTo } : {}),
        headers: rendered.headers,
      },
      idempotencyKey ? { idempotencyKey } : undefined
    )
    // The SDK resolves `{ error }` for HTTP and network failures instead of throwing.
    if (error) {
      const name = error.name || "ResendError"
      const status = (error as { statusCode?: number | null }).statusCode
      // A 4xx (429 included) is a definite refusal; no status (network) or a 5xx is not.
      // 409 is the exception: Resend answers it when the idempotency key was
      // already used, so an earlier call with this key may have delivered.
      if (status === 409) return { kind: "unknown", error: name }
      if (typeof status === "number" && status >= 400 && status < 500) return { kind: "failed", error: name }
      return { kind: "unknown", error: name }
    }
    return { kind: "sent", id: data?.id }
  } catch (err) {
    return { kind: "unknown", error: errorName(err) }
  }
}

function report(campaign: string, mode: SendReport["mode"], eligible: number, outcomes: DeliveryOutcome[]): SendReport {
  const counts = emptyCounts()
  for (const o of outcomes) counts[o.result]++
  return { campaign, mode, eligible, outcomes, counts }
}

/**
 * One deliberate send to one address, before any batch: subject prefixed
 * `[TEST] `, the same rendering and headers, and nothing written to the
 * deliveries table. Refuses a suppressed address and runs the link preflight.
 */
export async function sendAnnouncementTest(content: AnnouncementContent, to: string): Promise<SendReport> {
  assertContent(content)
  const email = normalizeEmail(typeof to === "string" ? to : "")
  if (!LOOKS_LIKE_EMAIL.test(email)) throw new AnnouncementError("The test recipient must be an email address")
  assertTransport()
  assertSigningSecret()
  await assertLinksResolve()

  const user = await db.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  })
  if (await isSuppressed({ id: user?.id ?? null, email })) {
    throw new AnnouncementError("The test recipient is unsubscribed from announcements; pick another address")
  }

  const subject: UnsubscribeSubject = user ? { kind: "user", userId: user.id } : { kind: "email", email }
  const rendered = renderAnnouncement({ ...content, subject: `[TEST] ${content.subject}` }, createUnsubscribeToken(subject))
  const resend = new Resend(process.env.RESEND_API_KEY)
  // No idempotency key: each test send is deliberate.
  const result = await deliver(resend, content.from ?? getEmailFrom(), email, rendered, content.replyTo)
  const base = { userId: user?.id ?? null, email }
  const outcome: DeliveryOutcome =
    result.kind === "sent"
      ? { ...base, result: "sent", ...(result.id ? { resendId: result.id } : {}) }
      : { ...base, result: result.kind === "failed" ? "failed" : "skipped_unknown", error: result.error }
  return report(content.campaign, "test", 1, [outcome])
}

/**
 * Walk every eligible recipient, strictly one at a time. A dry run
 * (`send: false`) touches neither Resend nor the deliveries table and reports
 * what a send would do from current state. A send requires `limit`, which caps
 * actual send attempts in this run — skips do not count — so `limit: 50` is
 * "the next 50 people who have not got it yet".
 */
export async function runAnnouncement(
  content: AnnouncementContent,
  opts: {
    send: boolean
    limit?: number
    delayMs?: number
    retryUnknown?: boolean
    onOutcome?: (o: DeliveryOutcome) => void
  }
): Promise<SendReport> {
  assertContent(content)
  if (opts.limit !== undefined && !(Number.isInteger(opts.limit) && opts.limit > 0)) {
    throw new AnnouncementError("limit must be a positive integer")
  }
  if (opts.send && opts.limit === undefined) {
    throw new AnnouncementError("send requires limit (batches are approved one by one)")
  }
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS
  if (!(Number.isInteger(delayMs) && delayMs >= 0)) throw new AnnouncementError("delayMs must be a non-negative integer")
  assertSigningSecret()
  if (opts.send) {
    assertTransport()
    await assertLinksResolve()
  }

  const { campaign } = content
  const from = content.from ?? getEmailFrom()
  const resend = opts.send ? new Resend(process.env.RESEND_API_KEY) : null
  const recipients = await getAnnouncementRecipients()
  const outcomes: DeliveryOutcome[] = []
  const emit = (o: DeliveryOutcome) => {
    outcomes.push(o)
    opts.onOutcome?.(o)
  }

  let attempts = 0
  let lastCallAt: number | null = null
  for (const recipient of recipients) {
    if (opts.limit !== undefined && attempts >= opts.limit) break
    const base = { userId: recipient.id, email: recipient.email }
    const key = { campaign_email: { campaign, email: recipient.email } }

    // Spaced out to stay under the provider's rate limit. The wait sits above
    // every read, so the checks below are fresh when the reservation is made;
    // skips after a wait cost nothing more.
    if (lastCallAt !== null && delayMs > 0) {
      const wait = lastCallAt + delayMs - Date.now()
      if (wait > 0) await sleep(wait)
    }

    // 1a. The user fence: this person already got (or may have got) the campaign
    //     at another address — an address change after delivery.
    const byUser = await db.announcementDelivery.findMany({
      where: { campaign, userId: recipient.id, status: { in: ["sent", "sending"] } },
      select: { status: true, email: true },
    })
    const elsewhere = byUser.filter((row) => row.email !== recipient.email)
    if (elsewhere.some((row) => row.status === "sent")) {
      emit({ ...base, result: "skipped_sent" })
      continue
    }
    if (elsewhere.length > 0) {
      emit({ ...base, result: "skipped_unknown" })
      continue
    }

    // 1b. The address fence: what earlier runs left for this address.
    const existing = await db.announcementDelivery.findUnique({
      where: key,
      select: { status: true, updatedAt: true, attempts: true },
    })
    if (existing?.status === "sent") {
      emit({ ...base, result: "skipped_sent" })
      continue
    }
    if (existing?.status === "sending" && !opts.retryUnknown) {
      emit({ ...base, result: "skipped_unknown" })
      continue
    }

    // 2. A fresh read right before reserving: the person may have been deleted,
    //    deactivated, unverified, unsubscribed or changed address since the
    //    recipient list was read.
    const current = await db.user.findUnique({
      where: { id: recipient.id },
      select: { email: true, isActive: true, emailVerified: true },
    })
    if (
      !current ||
      !current.isActive ||
      !current.emailVerified ||
      normalizeEmail(current.email ?? "") !== recipient.email ||
      (await isSuppressed({ id: recipient.id, email: recipient.email }))
    ) {
      emit({ ...base, result: "skipped_suppressed" })
      continue
    }

    // Rendered before anything is reserved, so a render failure never leaves a
    // row stuck in `sending`.
    const rendered = renderAnnouncement(content, createUnsubscribeToken({ kind: "user", userId: recipient.id }))

    if (!resend) {
      attempts++
      emit({ ...base, result: "would_send" })
      continue
    }

    // 3. Reserve. Losing the reservation means another run holds this address.
    let reserved: boolean
    if (!existing) {
      try {
        await db.announcementDelivery.create({
          data: { campaign, userId: recipient.id, email: recipient.email, status: "sending" },
        })
        reserved = true
      } catch (err) {
        const code = prismaCode(err)
        // P2003: the user row vanished between the read and the insert.
        if (code === "P2003") {
          emit({ ...base, result: "skipped_suppressed" })
          continue
        }
        if (code !== "P2002") throw err
        reserved = false
      }
    } else {
      // Compare-and-swap: two runs retrying the same row cannot both win, since
      // every claim bumps updatedAt and attempts.
      const claimed = await db.announcementDelivery.updateMany({
        where: {
          campaign,
          email: recipient.email,
          status: existing.status,
          updatedAt: existing.updatedAt,
          attempts: existing.attempts,
        },
        data: { status: "sending", attempts: { increment: 1 }, error: null, userId: recipient.id },
      })
      reserved = claimed.count > 0
    }
    if (!reserved) {
      emit({ ...base, result: "skipped_unknown" })
      continue
    }

    // 4. Send.
    attempts++
    lastCallAt = Date.now()
    const result = await deliver(resend, from, recipient.email, rendered, content.replyTo, `${campaign}/${recipient.id}`)

    // 5. Log. If this write fails the row stays `sending` and the run aborts:
    //    a rerun reports it as skipped_unknown instead of mailing twice.
    if (result.kind === "sent") {
      await db.announcementDelivery.update({
        where: key,
        data: { status: "sent", resendId: result.id ?? null, error: null },
      })
      emit({ ...base, result: "sent", ...(result.id ? { resendId: result.id } : {}) })
    } else if (result.kind === "failed") {
      await db.announcementDelivery.update({ where: key, data: { status: "failed", error: result.error } })
      emit({ ...base, result: "failed", error: result.error })
    } else {
      // Unknown outcome: keep `sending` so no rerun mails twice by default.
      await db.announcementDelivery.update({ where: key, data: { error: result.error } })
      emit({ ...base, result: "skipped_unknown", error: result.error })
    }
  }

  return report(campaign, opts.send ? "send" : "dry-run", recipients.length, outcomes)
}

/** Delivery-log counts for a campaign. */
export async function getCampaignStatus(campaign: string): Promise<Record<"sending" | "sent" | "failed", number>> {
  assertCampaign(campaign)
  const [sending, sent, failed] = await Promise.all(
    (["sending", "sent", "failed"] as const).map((status) => db.announcementDelivery.count({ where: { campaign, status } }))
  )
  return { sending, sent, failed }
}

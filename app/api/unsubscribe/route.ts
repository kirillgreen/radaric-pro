import { NextRequest, NextResponse } from "next/server"
import * as Sentry from "@sentry/nextjs"
import { recordUnsubscribe } from "@/lib/email-suppression"
import { getAppBaseUrl } from "@/lib/email-sender"
import { RATE_LIMITS, checkKeyRateLimit, getClientIp } from "@/lib/rate-limit"
import { verifyUnsubscribeToken, type UnsubscribeSubject } from "@/lib/unsubscribe-token"

export const dynamic = "force-dynamic"

// POST /api/unsubscribe — RAD-444. Two callers:
//
//  - RFC 8058 one-click: a mail provider POSTs `List-Unsubscribe=One-Click` to
//    the URL from the List-Unsubscribe header (token in the query). It wants a
//    plain status code, never a redirect.
//  - The confirmation form on /unsubscribe (token in a hidden field). A human
//    gets a 303 back to the status page.
//
// GET never writes: mail scanners prefetch links, and a prefetch must never
// unsubscribe anyone. A client without RFC 8058 support opens the
// List-Unsubscribe URL with GET, so GET only redirects to the confirmation
// page at /unsubscribe, which reads and asks.
//
// The per-IP limit counts invalid tokens only: guessing is what it slows down,
// and a provider's one-click POSTs for many recipients share a few IPs, so a
// valid token is never refused for IP volume. A valid token has its own small
// per-subject budget: a provider sends one POST per recipient, and replaying
// one token must not buy unlimited DB writes.

const NO_STORE = { "Cache-Control": "no-store" }

function plainText(body: string, status: number): NextResponse {
  return new NextResponse(body, {
    status,
    headers: { ...NO_STORE, "Content-Type": "text/plain; charset=utf-8" },
  })
}

function statusRedirect(status: "done" | "invalid" | "error"): NextResponse {
  // Canonical base, never the request host: the origin is reachable directly,
  // and an unauthenticated request must not steer the redirect target (same
  // reasoning as app/api/auth/verify-email).
  const res = NextResponse.redirect(`${getAppBaseUrl()}/unsubscribe?status=${status}`, 303)
  res.headers.set("Cache-Control", "no-store")
  return res
}

/** Report a failure without the address: no raw error message, no request URL (its token can encode one). */
function reportFailure(err: unknown): void {
  const reason = err instanceof Error ? err.name : "unknown"
  Sentry.withScope((scope) => {
    scope.setTag("route", "unsubscribe")
    scope.setExtra("reason", reason)
    scope.addEventProcessor((event) => {
      delete event.request
      return event
    })
    Sentry.captureException(new Error(`unsubscribe: recording failed (${reason})`))
  })
  console.error(`[unsubscribe] recording failed (${reason})`)
}

export function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") ?? ""
  const target = `${getAppBaseUrl()}/unsubscribe${token ? `?token=${encodeURIComponent(token)}` : ""}`
  const res = NextResponse.redirect(target, 303)
  res.headers.set("Cache-Control", "no-store")
  return res
}

function subjectKey(subject: UnsubscribeSubject): string {
  return subject.kind === "user" ? `u:${subject.userId}` : `e:${subject.email}`
}

export async function POST(req: NextRequest) {
  // A missing or unparsable body is just "no fields".
  let form: FormData | null = null
  try {
    form = await req.formData()
  } catch {
    form = null
  }
  const field = (name: string): string | null => {
    const value = form?.get(name)
    return typeof value === "string" ? value : null
  }

  const queryToken = req.nextUrl.searchParams.get("token")
  const token = queryToken || field("token") || ""
  // The confirmation form always sends a form body with the token in a field.
  // A POST with the token in the query and no parsable form is a mail
  // provider whose body we could not read: answer it like a one-click.
  const oneClick = field("List-Unsubscribe") === "One-Click" || (!form && !!queryToken)
  const subject = verifyUnsubscribeToken(token)
  if (!subject) {
    const limited = checkKeyRateLimit("unsubscribe-ip", getClientIp(req.headers), RATE_LIMITS.unsubscribeIp)
    if (limited) return limited
  } else {
    const limited = checkKeyRateLimit("unsubscribe-subject", subjectKey(subject), RATE_LIMITS.unsubscribeSubject)
    if (limited) return limited
  }

  if (oneClick) {
    if (!subject) return plainText("Invalid unsubscribe link.", 400)
    try {
      await recordUnsubscribe(subject, "one_click")
    } catch (err) {
      reportFailure(err)
      return plainText("Could not record the unsubscribe. Try again later.", 500)
    }
    return plainText("Unsubscribed.", 200)
  }

  if (!subject) return statusRedirect("invalid")
  try {
    await recordUnsubscribe(subject, "unsubscribe")
  } catch (err) {
    reportFailure(err)
    return statusRedirect("error")
  }
  return statusRedirect("done")
}

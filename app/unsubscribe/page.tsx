import type { Metadata } from "next"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { UNSUBSCRIBE_CONFIRM_HEADING, verifyUnsubscribeToken } from "@/lib/unsubscribe-token"

// RAD-444: the page an announcement's footer link opens. It only reads: a valid
// token gets a confirmation form that POSTs to /api/unsubscribe, because mail
// scanners prefetch links and a prefetch must never unsubscribe anyone.

export const dynamic = "force-dynamic"

export const metadata: Metadata = {
  title: "Unsubscribe",
  robots: { index: false, follow: false },
}

type State = "confirm" | "done" | "invalid" | "error"

const COPY: Record<State, { title: string; body: string }> = {
  confirm: {
    title: UNSUBSCRIBE_CONFIRM_HEADING,
    body: "We'll stop sending you product news and release announcements. Account emails, such as password resets, will still arrive.",
  },
  done: {
    title: "You're unsubscribed",
    body: "We won't send you Radaric announcements anymore. Account emails, such as password resets, will still arrive.",
  },
  invalid: {
    title: "This link doesn't work",
    body: "The unsubscribe link is incomplete or damaged. Open it again from the email you received.",
  },
  error: {
    title: "Something went wrong",
    body: "We couldn't record your request. Try the link again in a minute.",
  },
}

const STATUSES: ReadonlySet<string> = new Set(["done", "invalid", "error"])

export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[]; status?: string | string[] }>
}) {
  const params = await searchParams
  const status = typeof params.status === "string" ? params.status : undefined
  const token = typeof params.token === "string" ? params.token : undefined

  let state: State = "invalid"
  if (status && STATUSES.has(status)) state = status as State
  else if (token && verifyUnsubscribeToken(token)) state = "confirm"

  const copy = COPY[state]

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">{copy.title}</h1>
      <p className="text-sm text-muted-foreground">{copy.body}</p>
      {state === "confirm" && token ? (
        <form method="post" action="/api/unsubscribe">
          <input type="hidden" name="token" value={token} />
          <Button type="submit">Unsubscribe</Button>
        </form>
      ) : (
        <Link href="/" className="text-sm font-medium link">
          Go to Radaric
        </Link>
      )}
    </main>
  )
}

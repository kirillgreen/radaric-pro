/**
 * Send a product announcement to every eligible Radaric user (RAD-444).
 *
 * Eligible = active, verified address, not unsubscribed. Every mail carries an
 * unsubscribe footer and RFC 8058 List-Unsubscribe headers. The delivery log
 * (`announcement_deliveries`) makes reruns safe: nobody is mailed twice for the
 * same --campaign. Nothing is sent without --send or --test-to.
 *
 * Usage (needs DATABASE_URL, UNSUBSCRIBE_SECRET or AUTH_SECRET/NEXTAUTH_SECRET,
 * NEXT_PUBLIC_APP_URL, and RESEND_API_KEY for --send / --test-to; EMAIL_FROM
 * sets the default sender):
 *   source .env && npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>] [--from "<from>"] [--reply-to <addr>] --test-to <addr>
 *   source .env && npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>]            # dry run (default)
 *   source .env && npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>] --send --limit <N> [--delay-ms 600] [--retry-unknown]
 *   source .env && npx tsx scripts/send-announcement.ts --campaign <slug> --status
 *
 * For a production send the environment must carry the production values of
 * all of the above.
 *
 * Bodies: plain text is required; `{{unsubscribe_url}}` in a body is replaced
 * with the unsubscribe page link (then no footer is added to that body).
 * --send needs --limit: batches are approved one by one, and the limit counts
 * actual send attempts, so `--limit 50` is "the next 50 who haven't got it".
 * --retry-unknown re-sends rows left in `sending` (a crashed run, a Resend 5xx
 * or a network error: the outcome is unknown, the mail may have left).
 * --send and --test-to first check that the unsubscribe links resolve on the
 * deployed app (public https base URL, same signing secret) and refuse otherwise.
 *
 * Output: one line per recipient (result, user id, masked address), then the
 * counts and the link base URL as one JSON line. Errors print a safe message
 * or just the error name (and Prisma code), never a raw provider message.
 * Exit codes: 0 done, 1 usage or setup error, 2 at least one send failed.
 */
import { readFileSync } from "node:fs"
import {
  describeCliError,
  maskEmail,
  parseArgs,
  USAGE,
  UsageError,
  type CliCommand,
  type ContentArgs,
} from "@/lib/announcements/cli"
import { getSiteUrl } from "@/lib/site-url"

function usage(msg?: string): never {
  if (msg) console.error(`\n❌ ${msg}`)
  console.error(`\n${USAGE}\n`)
  process.exit(1)
}

function parse(): CliCommand {
  try {
    return parseArgs(process.argv.slice(2))
  } catch (err) {
    if (err instanceof UsageError) usage(err.message)
    throw err
  }
}

function readBody(path: string, flag: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    usage(`${flag}: cannot read "${path}"`)
  }
}

async function main() {
  const cmd = parse()
  if (cmd.mode === "help") {
    console.log(USAGE)
    return
  }

  // Imported only past argument checks, so a usage error needs no database.
  const { db } = await import("@/lib/db")
  const { AnnouncementError, getCampaignStatus, runAnnouncement, sendAnnouncementTest } = await import(
    "@/lib/announcements/send"
  )
  type Outcome = Awaited<ReturnType<typeof runAnnouncement>>["outcomes"][number]
  const printOutcome = (o: Outcome) =>
    console.log(
      [o.result.padEnd(18), o.userId ?? "-", maskEmail(o.email), o.resendId ?? "", o.error ?? ""].join("  ").trimEnd()
    )
  const content = (c: ContentArgs) => ({
    campaign: c.campaign,
    subject: c.subject,
    text: readBody(c.textFile, "--text-file"),
    ...(c.htmlFile ? { html: readBody(c.htmlFile, "--html-file") } : {}),
    ...(c.from ? { from: c.from } : {}),
    ...(c.replyTo ? { replyTo: c.replyTo } : {}),
  })

  try {
    if (cmd.mode === "status") {
      console.log(JSON.stringify({ campaign: cmd.campaign, ...(await getCampaignStatus(cmd.campaign)) }))
      return
    }
    const report =
      cmd.mode === "test"
        ? await sendAnnouncementTest(content(cmd.content), cmd.testTo)
        : await runAnnouncement(content(cmd.content), {
            send: cmd.mode === "send",
            limit: cmd.limit,
            ...(cmd.mode === "send" ? { delayMs: cmd.delayMs, retryUnknown: cmd.retryUnknown, onOutcome: printOutcome } : {}),
          })
    // A send streams its lines as it goes; a dry run and a test print them now.
    if (cmd.mode !== "send") report.outcomes.forEach(printOutcome)
    console.log(
      JSON.stringify({
        campaign: report.campaign,
        mode: report.mode,
        eligible: report.eligible,
        counts: report.counts,
        // Where the unsubscribe links in these mails point.
        linkBaseUrl: getSiteUrl(),
      })
    )
    if (report.counts.failed > 0) process.exitCode = 2
  } catch (err) {
    console.error(`\n❌ ${describeCliError(err, [UsageError, AnnouncementError])}`)
    process.exitCode = 1
  } finally {
    await db.$disconnect()
  }
}

main().catch((err) => {
  console.error(`\n❌ ${describeCliError(err, [UsageError])}`)
  process.exit(1)
})

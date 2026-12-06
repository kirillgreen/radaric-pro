// Argument parsing for scripts/send-announcement.ts (RAD-444), kept pure so it
// is testable without a database or a mail transport.

export const USAGE = `Usage:
  npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>] [--from "<from>"] [--reply-to <addr>] --test-to <addr>
  npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>]            # dry run (default): counts + who would get it
  npx tsx scripts/send-announcement.ts --campaign <slug> --subject "<subject>" --text-file <path> [--html-file <path>] --send --limit <N> [--delay-ms 600] [--retry-unknown]
  npx tsx scripts/send-announcement.ts --campaign <slug> --status

Without --send and without --test-to it is a dry run. --send requires --limit (batches are approved one by one).
Exit codes: 0 done, 1 usage or setup error, 2 at least one send failed.`

export class UsageError extends Error {
  override name = "UsageError"
}

export type ContentArgs = {
  campaign: string
  subject: string
  textFile: string
  htmlFile?: string
  from?: string
  replyTo?: string
}

export type CliCommand =
  | { mode: "help" }
  | { mode: "status"; campaign: string }
  | { mode: "test"; content: ContentArgs; testTo: string }
  | { mode: "dry-run"; content: ContentArgs; limit?: number }
  | { mode: "send"; content: ContentArgs; limit: number; delayMs?: number; retryUnknown: boolean }

const VALUE_FLAGS = [
  "--campaign",
  "--subject",
  "--text-file",
  "--html-file",
  "--from",
  "--reply-to",
  "--test-to",
  "--limit",
  "--delay-ms",
] as const
const BOOLEAN_FLAGS = ["--send", "--status", "--retry-unknown", "--help", "-h"] as const

type ValueFlag = (typeof VALUE_FLAGS)[number]
type BooleanFlag = (typeof BOOLEAN_FLAGS)[number]

function isValueFlag(arg: string): arg is ValueFlag {
  return (VALUE_FLAGS as readonly string[]).includes(arg)
}
function isBooleanFlag(arg: string): arg is BooleanFlag {
  return (BOOLEAN_FLAGS as readonly string[]).includes(arg)
}

function positiveInt(flag: string, raw: string): number {
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError(`${flag} must be a positive integer, got "${raw}"`)
  }
  return n
}

function nonNegativeInt(flag: string, raw: string): number {
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) {
    throw new UsageError(`${flag} must be a non-negative integer, got "${raw}"`)
  }
  return n
}

/** Parse argv (without node and the script path). Throws UsageError on anything ambiguous. */
export function parseArgs(argv: string[]): CliCommand {
  const values = new Map<ValueFlag, string>()
  const flags = new Set<BooleanFlag>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (isBooleanFlag(arg)) {
      flags.add(arg)
    } else if (isValueFlag(arg)) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`)
      if (values.has(arg)) throw new UsageError(`${arg} given twice`)
      values.set(arg, value)
      i++
    } else {
      throw new UsageError(`Unknown argument "${arg}"`)
    }
  }

  if (flags.has("--help") || flags.has("-h")) return { mode: "help" }
  if (argv.length === 0) throw new UsageError("No arguments")

  const send = flags.has("--send")
  const testTo = values.get("--test-to")
  // Checked first and without touching anything else: the cheapest guard
  // against a real send nobody sized.
  if (send && testTo !== undefined) throw new UsageError("Use either --send or --test-to, not both")
  if (send && !values.has("--limit")) throw new UsageError("--send requires --limit <N> (batches are approved one by one)")

  const campaign = values.get("--campaign")
  if (!campaign) throw new UsageError("--campaign <slug> is required")

  if (flags.has("--status")) {
    const extra = [...values.keys()].filter((k) => k !== "--campaign")
    if (send || flags.has("--retry-unknown") || extra.length > 0) {
      throw new UsageError("--status takes only --campaign")
    }
    return { mode: "status", campaign }
  }

  const subject = values.get("--subject")
  const textFile = values.get("--text-file")
  if (!subject?.trim()) throw new UsageError('--subject "<subject>" is required')
  if (!textFile) throw new UsageError("--text-file <path> is required")
  const content: ContentArgs = {
    campaign,
    subject,
    textFile,
    ...(values.has("--html-file") ? { htmlFile: values.get("--html-file") } : {}),
    ...(values.has("--from") ? { from: values.get("--from") } : {}),
    ...(values.has("--reply-to") ? { replyTo: values.get("--reply-to") } : {}),
  }

  if (!send && (values.has("--delay-ms") || flags.has("--retry-unknown"))) {
    throw new UsageError("--delay-ms and --retry-unknown apply only to --send")
  }

  if (testTo !== undefined) {
    if (values.has("--limit")) throw new UsageError("--limit does not apply to --test-to")
    return { mode: "test", content, testTo }
  }

  if (send) {
    const limit = positiveInt("--limit", values.get("--limit") as string)
    const delayRaw = values.get("--delay-ms")
    return {
      mode: "send",
      content,
      limit,
      ...(delayRaw !== undefined ? { delayMs: nonNegativeInt("--delay-ms", delayRaw) } : {}),
      retryUnknown: flags.has("--retry-unknown"),
    }
  }

  const limitRaw = values.get("--limit")
  return { mode: "dry-run", content, ...(limitRaw !== undefined ? { limit: positiveInt("--limit", limitRaw) } : {}) }
}

/** `k***@e***.com`: enough to recognize a row, not enough to harvest the list. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@")
  if (at <= 0) return "***"
  const domain = email.slice(at + 1)
  const dot = domain.lastIndexOf(".")
  const maskedDomain = dot > 0 ? `${domain[0]}***${domain.slice(dot)}` : domain ? `${domain[0]}***` : "***"
  return `${email[0]}***@${maskedDomain}`
}

/**
 * The line printed for a failed command. Only errors of a known-safe class
 * (usage errors, the send module's own) print their message; anything else
 * (Prisma, Resend, the network) can carry an address or a connection string,
 * so only its name and Prisma code are shown.
 */
export function describeCliError(err: unknown, safeClasses: ReadonlyArray<abstract new (...args: never[]) => Error>): string {
  if (err instanceof Error && safeClasses.some((cls) => err instanceof cls)) return err.message
  const name = err instanceof Error && err.name ? err.name : "UnknownError"
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined
  return typeof code === "string" && /^P\d{4}$/.test(code) ? `${name} (${code})` : name
}

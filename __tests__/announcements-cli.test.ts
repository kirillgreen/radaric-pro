// @vitest-environment node

/**
 * RAD-444 — argument rules for scripts/send-announcement.ts.
 *
 * Dry run is the default; --send must be sized with --limit and can never be
 * combined with --test-to; --status takes only --campaign. Anything unknown or
 * ambiguous is a usage error, never a guess.
 */

import { describe, expect, it } from "vitest"
import { describeCliError, maskEmail, parseArgs, USAGE, UsageError } from "@/lib/announcements/cli"

const BASE = ["--campaign", "oss-launch", "--subject", "Radaric is open source", "--text-file", "body.txt"]
const CONTENT = { campaign: "oss-launch", subject: "Radaric is open source", textFile: "body.txt" }

function usageError(argv: string[]): string {
  try {
    parseArgs(argv)
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError)
    return (err as Error).message
  }
  throw new Error(`expected a usage error for: ${argv.join(" ")}`)
}

describe("parseArgs", () => {
  it("is a dry run by default", () => {
    expect(parseArgs(BASE)).toEqual({ mode: "dry-run", content: CONTENT })
  })

  it("carries the optional bodies and sender", () => {
    expect(
      parseArgs([...BASE, "--html-file", "body.html", "--from", "Radaric <news@example.com>", "--reply-to", "r@example.com"])
    ).toEqual({
      mode: "dry-run",
      content: { ...CONTENT, htmlFile: "body.html", from: "Radaric <news@example.com>", replyTo: "r@example.com" },
    })
  })

  it("parses a sized send", () => {
    expect(parseArgs([...BASE, "--send", "--limit", "50", "--delay-ms", "800", "--retry-unknown"])).toEqual({
      mode: "send",
      content: CONTENT,
      limit: 50,
      delayMs: 800,
      retryUnknown: true,
    })
    expect(parseArgs([...BASE, "--send", "--limit", "1"])).toEqual({ mode: "send", content: CONTENT, limit: 1, retryUnknown: false })
  })

  it("refuses --send without --limit, before anything else is checked", () => {
    expect(usageError(["--send", "--campaign", "x"])).toMatch(/--send requires --limit/)
    expect(usageError([...BASE, "--send"])).toMatch(/--send requires --limit/)
  })

  it.each(["0", "-3", "1.5", "ten", ""])("refuses --limit %s", (limit) => {
    expect(usageError([...BASE, "--send", "--limit", limit])).toMatch(/--limit/)
  })

  it("refuses --send together with --test-to", () => {
    expect(usageError([...BASE, "--send", "--limit", "5", "--test-to", "t@example.com"])).toMatch(/not both/)
  })

  it("parses a test send and refuses --limit on it", () => {
    expect(parseArgs([...BASE, "--test-to", "t@example.com"])).toEqual({ mode: "test", content: CONTENT, testTo: "t@example.com" })
    expect(usageError([...BASE, "--test-to", "t@example.com", "--limit", "3"])).toMatch(/--limit/)
  })

  it("parses --status with only --campaign", () => {
    expect(parseArgs(["--campaign", "oss-launch", "--status"])).toEqual({ mode: "status", campaign: "oss-launch" })
    expect(usageError([...BASE, "--status"])).toMatch(/--status takes only --campaign/)
  })

  it("keeps --delay-ms and --retry-unknown to --send", () => {
    expect(usageError([...BASE, "--delay-ms", "100"])).toMatch(/only to --send/)
    expect(usageError([...BASE, "--retry-unknown"])).toMatch(/only to --send/)
  })

  it("requires campaign, subject and text file", () => {
    expect(usageError(["--subject", "s", "--text-file", "b"])).toMatch(/--campaign/)
    expect(usageError(["--campaign", "c", "--text-file", "b"])).toMatch(/--subject/)
    expect(usageError(["--campaign", "c", "--subject", "s"])).toMatch(/--text-file/)
  })

  it("refuses unknown arguments, missing values and repeats", () => {
    expect(usageError([...BASE, "--sned"])).toMatch(/Unknown argument/)
    expect(usageError([...BASE, "stray"])).toMatch(/Unknown argument/)
    expect(usageError(["--campaign"])).toMatch(/needs a value/)
    expect(usageError(["--campaign", "--status"])).toMatch(/needs a value/)
    expect(usageError([...BASE, "--campaign", "other"])).toMatch(/twice/)
    expect(usageError([])).toMatch(/No arguments/)
  })

  it("returns help for --help and -h", () => {
    expect(parseArgs(["--help"])).toEqual({ mode: "help" })
    expect(parseArgs(["-h", ...BASE, "--send"])).toEqual({ mode: "help" })
  })

  it("documents all four forms in USAGE", () => {
    expect(USAGE).toContain("--test-to <addr>")
    expect(USAGE).toContain("# dry run (default)")
    expect(USAGE).toContain("--send --limit <N> [--delay-ms 600] [--retry-unknown]")
    expect(USAGE).toContain("--campaign <slug> --status")
  })
})

describe("maskEmail", () => {
  it("keeps the first letter of each part and the top-level domain", () => {
    expect(maskEmail("kirill@kirill.green")).toBe("k***@k***.green")
    expect(maskEmail("kirill@mail.example.com")).toBe("k***@m***.com")
    expect(maskEmail("a@b.co")).toBe("a***@b***.co")
    expect(maskEmail("k@example.com")).toBe("k***@e***.com")
  })

  it("masks a dotless or empty domain too", () => {
    expect(maskEmail("root@localhost")).toBe("r***@l***")
    expect(maskEmail("x@")).toBe("x***@***")
  })

  it("masks anything without a usable local part entirely", () => {
    expect(maskEmail("@nolocal.com")).toBe("***")
    expect(maskEmail("plain")).toBe("***")
  })
})

describe("describeCliError", () => {
  class SafeError extends Error {
    override name = "SafeError"
  }

  it("prints the message of a known-safe class", () => {
    expect(describeCliError(new UsageError("--limit: must be a positive integer"), [UsageError])).toBe(
      "--limit: must be a positive integer"
    )
    expect(describeCliError(new SafeError("Set NEXT_PUBLIC_APP_URL"), [UsageError, SafeError])).toBe("Set NEXT_PUBLIC_APP_URL")
  })

  it("prints only the name and Prisma code of anything else, never the message", () => {
    const prisma = Object.assign(new Error("Invalid `prisma.user.findMany()`: reader@example.com"), {
      name: "PrismaClientKnownRequestError",
      code: "P2025",
    })
    expect(describeCliError(prisma, [UsageError])).toBe("PrismaClientKnownRequestError (P2025)")
    const conn = Object.assign(new Error("connect ECONNREFUSED postgres://u:pw@db:5432"), { code: "ECONNREFUSED" })
    expect(describeCliError(conn, [UsageError])).toBe("Error")
    expect(describeCliError(new SafeError("not listed"), [UsageError])).toBe("SafeError")
    expect(describeCliError("a string", [UsageError])).toBe("UnknownError")
  })
})

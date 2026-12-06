// @vitest-environment node

/**
 * RAD-444 — stateless unsubscribe tokens.
 *
 * The link in an announcement must keep working for years without a DB row per
 * mail, so the token carries its subject and an HMAC over it. The key is
 * derived from UNSUBSCRIBE_SECRET when set, else the auth secret (AUTH_SECRET,
 * else NEXTAUTH_SECRET — next-auth's own precedence); verifying accepts any of
 * the three, so an auth-secret rotation keeps old links working. Without a
 * secret the module fails closed. Anything malformed or tampered with verifies
 * to null and never throws.
 */

import crypto from "crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  buildOneClickUnsubscribeUrl,
  buildUnsubscribeUrl,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
} from "@/lib/unsubscribe-token"

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url")

/** Re-sign a payload with a given secret, exactly as the module documents. */
function signWith(secret: string, payload: string): string {
  const key = crypto.createHmac("sha256", secret).update("radaric:unsubscribe:v1").digest()
  const mac = crypto.createHmac("sha256", key).update(`v1.${payload}`).digest("base64url")
  return `${b64(payload)}.${mac}`
}

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv("UNSUBSCRIBE_SECRET", "")
  vi.stubEnv("AUTH_SECRET", "test-auth-secret")
  vi.stubEnv("NEXTAUTH_SECRET", "")
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "")
  vi.stubEnv("NEXTAUTH_URL", "")
})

describe("createUnsubscribeToken / verifyUnsubscribeToken", () => {
  it("round-trips a user subject", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "cuid_user_1" })
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "user", userId: "cuid_user_1" })
  })

  it("round-trips an email subject, normalized to trimmed lowercase", () => {
    const token = createUnsubscribeToken({ kind: "email", email: "  Reader@Example.COM " })
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "email", email: "reader@example.com" })
    // Same address, any casing → the same token.
    expect(createUnsubscribeToken({ kind: "email", email: "reader@example.com" })).toBe(token)
  })

  it("matches the documented format: base64url(payload).base64url(full 32-byte MAC)", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    expect(token).toBe(signWith("test-auth-secret", "u:u1"))
    expect(Buffer.from(token.split(".")[1], "base64url")).toHaveLength(32)
  })

  it("rejects a tampered payload", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "victim" })
    const mac = token.split(".")[1]
    expect(verifyUnsubscribeToken(`${b64("u:attacker")}.${mac}`)).toBeNull()
  })

  it("rejects a tampered MAC", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    const [payload, mac] = token.split(".")
    const flipped = Buffer.from(mac, "base64url")
    flipped[0] ^= 0x01
    expect(verifyUnsubscribeToken(`${payload}.${flipped.toString("base64url")}`)).toBeNull()
  })

  it("rejects a MAC whose spare trailing bits are set (non-canonical encoding)", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    const [payload, mac] = token.split(".")
    // 32 bytes -> 43 chars; the last char carries 2 spare bits. Find an alias
    // that decodes to the same bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const head = mac.slice(0, -1)
    const alias = [...alphabet]
      .map((c) => head + c)
      .find((m) => m !== mac && Buffer.from(m, "base64url").equals(Buffer.from(mac, "base64url")))
    expect(alias).toBeDefined()
    expect(verifyUnsubscribeToken(`${payload}.${alias}`)).toBeNull()
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "user", userId: "u1" })
  })

  it("rejects a truncated token", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    expect(verifyUnsubscribeToken(token.slice(0, -4))).toBeNull()
    expect(verifyUnsubscribeToken(token.split(".")[0])).toBeNull()
  })

  it("rejects a token signed with another secret", () => {
    expect(verifyUnsubscribeToken(signWith("some-other-secret", "u:u1"))).toBeNull()
  })

  it.each([
    ["empty", ""],
    ["no dot", "abcdef"],
    ["dot only", "."],
    ["empty payload", `.${"A".repeat(43)}`],
    ["bad base64", "!!!.@@@"],
    ["whitespace", "   "],
    ["huge", `${"A".repeat(10_000)}.${"A".repeat(43)}`],
  ])("returns null for garbage (%s) without throwing", (_label, garbage) => {
    expect(() => verifyUnsubscribeToken(garbage)).not.toThrow()
    expect(verifyUnsubscribeToken(garbage)).toBeNull()
  })

  it.each([
    ["unknown prefix", "x:u1"],
    ["empty user id", "u:"],
    ["empty email", "e:"],
    ["no prefix", "u1"],
    ["non-normalized email", "e:Reader@Example.com"],
    ["payload over 512 chars", `u:${"a".repeat(511)}`],
  ])("returns null for a correctly signed but invalid payload (%s)", (_label, payload) => {
    expect(verifyUnsubscribeToken(signWith("test-auth-secret", payload))).toBeNull()
  })

  it("falls back to NEXTAUTH_SECRET when AUTH_SECRET is unset or blank", () => {
    vi.stubEnv("AUTH_SECRET", "  ")
    vi.stubEnv("NEXTAUTH_SECRET", "legacy-secret")
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    expect(token).toBe(signWith("legacy-secret", "u:u1"))
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "user", userId: "u1" })
  })

  it("prefers AUTH_SECRET over NEXTAUTH_SECRET", () => {
    vi.stubEnv("NEXTAUTH_SECRET", "legacy-secret")
    expect(createUnsubscribeToken({ kind: "user", userId: "u1" })).toBe(signWith("test-auth-secret", "u:u1"))
  })

  it("fails closed with no secret: create throws, verify returns null", () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    vi.stubEnv("AUTH_SECRET", "")
    vi.stubEnv("NEXTAUTH_SECRET", "")
    expect(() => createUnsubscribeToken({ kind: "user", userId: "u1" })).toThrow(/UNSUBSCRIBE_SECRET, AUTH_SECRET or NEXTAUTH_SECRET/)
    expect(verifyUnsubscribeToken(token)).toBeNull()
    // And never a token "signed" with an empty key.
    expect(verifyUnsubscribeToken(signWith("", "u:u1"))).toBeNull()
  })

  it("signs with UNSUBSCRIBE_SECRET when it is set, and verifies either key", () => {
    vi.stubEnv("UNSUBSCRIBE_SECRET", "unsub-secret")
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    expect(token).toBe(signWith("unsub-secret", "u:u1"))
    expect(verifyUnsubscribeToken(token)).toEqual({ kind: "user", userId: "u1" })
    // A link mailed before UNSUBSCRIBE_SECRET was added still verifies.
    expect(verifyUnsubscribeToken(signWith("test-auth-secret", "u:u1"))).toEqual({ kind: "user", userId: "u1" })
    expect(verifyUnsubscribeToken(signWith("some-other-secret", "u:u1"))).toBeNull()
  })

  it("ignores a blank UNSUBSCRIBE_SECRET", () => {
    vi.stubEnv("UNSUBSCRIBE_SECRET", "   ")
    expect(createUnsubscribeToken({ kind: "user", userId: "u1" })).toBe(signWith("test-auth-secret", "u:u1"))
    expect(verifyUnsubscribeToken(signWith("   ", "u:u1"))).toBeNull()
  })

  it("keeps old links working across an auth-secret rotation once UNSUBSCRIBE_SECRET holds the old value", () => {
    const mailedBefore = createUnsubscribeToken({ kind: "user", userId: "u1" })
    // Rotation: the old auth secret moves to UNSUBSCRIBE_SECRET, a new one takes its place.
    vi.stubEnv("UNSUBSCRIBE_SECRET", "test-auth-secret")
    vi.stubEnv("AUTH_SECRET", "rotated-auth-secret")
    expect(verifyUnsubscribeToken(mailedBefore)).toEqual({ kind: "user", userId: "u1" })
    // New links keep the same key, so they look exactly like the old ones.
    expect(createUnsubscribeToken({ kind: "user", userId: "u1" })).toBe(mailedBefore)
    // NEXTAUTH_SECRET is accepted for verification too.
    vi.stubEnv("NEXTAUTH_SECRET", "legacy-secret")
    expect(verifyUnsubscribeToken(signWith("legacy-secret", "u:u2"))).toEqual({ kind: "user", userId: "u2" })
  })

  it("refuses to create a token for an empty subject", () => {
    expect(() => createUnsubscribeToken({ kind: "user", userId: "" })).toThrow()
    expect(() => createUnsubscribeToken({ kind: "email", email: "   " })).toThrow()
  })
})

describe("URL builders", () => {
  it("point at the page and the one-click endpoint under getAppBaseUrl()", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://curator.example/")
    expect(buildUnsubscribeUrl("tok.abc")).toBe("https://curator.example/unsubscribe?token=tok.abc")
    expect(buildOneClickUnsubscribeUrl("tok.abc")).toBe("https://curator.example/api/unsubscribe?token=tok.abc")
  })

  it("fall back to the same base chain as the other mail links", () => {
    expect(buildUnsubscribeUrl("t")).toBe("http://localhost:3000/unsubscribe?token=t")
    vi.stubEnv("NEXTAUTH_URL", "https://legacy.example")
    expect(buildOneClickUnsubscribeUrl("t")).toBe("https://legacy.example/api/unsubscribe?token=t")
  })

  it("a real token survives the URL round trip", () => {
    const token = createUnsubscribeToken({ kind: "email", email: "a+b@example.com" })
    const url = new URL(buildUnsubscribeUrl(token))
    expect(verifyUnsubscribeToken(url.searchParams.get("token") ?? "")).toEqual({ kind: "email", email: "a+b@example.com" })
  })
})

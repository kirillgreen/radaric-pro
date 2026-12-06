// Stateless unsubscribe tokens (RAD-444).
//
// An announcement link has to keep working for years and must not need a row
// per mail, so the token carries its subject and an HMAC over it:
//
//   base64url(payload) + "." + base64url(HMAC-SHA256(key, "v1." + payload))
//
// where payload is `u:<userId>` or `e:<normalized email>` and the key is
// HMAC-SHA256(secret, "radaric:unsubscribe:v1"), so the raw session secret never
// signs anything outside next-auth. Signing uses UNSUBSCRIBE_SECRET when set,
// else the auth secret next-auth already requires (AUTH_SECRET, else
// NEXTAUTH_SECRET); blank counts as unset. Verifying accepts a MAC under ANY of
// the three, so rotating the auth secret does not break links already sent:
// set UNSUBSCRIBE_SECRET to the old value first. Without a secret the module
// fails closed: creating throws, verifying returns null — never a token signed
// with an empty key. Tokens do not expire: an unsubscribe link from an old email
// must still work.
import crypto from "crypto"
import { getAppBaseUrl } from "@/lib/email-sender"

export type UnsubscribeSubject = { kind: "user"; userId: string } | { kind: "email"; email: string }

const KEY_CONTEXT = "radaric:unsubscribe:v1"
const MAC_CONTEXT = "v1."
const MAX_PAYLOAD_LENGTH = 512
// A valid token is far below this; anything longer is rejected before decoding.
const MAX_TOKEN_LENGTH = 2048
const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Trim + lowercase. The one normalization for stored and signed addresses. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/** Configured secrets, signing secret first; blank counts as unset, duplicates dropped. */
function readSecrets(): string[] {
  const out: string[] = []
  for (const value of [process.env.UNSUBSCRIBE_SECRET, process.env.AUTH_SECRET, process.env.NEXTAUTH_SECRET]) {
    if (value && value.trim() && !out.includes(value)) out.push(value)
  }
  return out
}

function deriveKey(secret: string): Buffer {
  return crypto.createHmac("sha256", secret).update(KEY_CONTEXT).digest()
}

function mac(key: Buffer, payload: string): Buffer {
  return crypto.createHmac("sha256", key).update(MAC_CONTEXT + payload).digest()
}

function parsePayload(payload: string): UnsubscribeSubject | null {
  if (payload.length > MAX_PAYLOAD_LENGTH) return null
  const value = payload.slice(2)
  if (payload.startsWith("u:") && value) return { kind: "user", userId: value }
  if (payload.startsWith("e:") && value && value === normalizeEmail(value)) return { kind: "email", email: value }
  return null
}

export function createUnsubscribeToken(subject: UnsubscribeSubject): string {
  const [signingSecret] = readSecrets()
  if (!signingSecret) throw new Error("Unsubscribe tokens need UNSUBSCRIBE_SECRET, AUTH_SECRET or NEXTAUTH_SECRET to be set")
  const key = deriveKey(signingSecret)
  const payload = subject.kind === "user" ? `u:${subject.userId}` : `e:${normalizeEmail(subject.email)}`
  if (!parsePayload(payload)) throw new Error("Cannot create an unsubscribe token for an empty or oversized subject")
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${mac(key, payload).toString("base64url")}`
}

/** The token's subject, or null for anything malformed, tampered with or unsigned. Never throws. */
export function verifyUnsubscribeToken(token: string): UnsubscribeSubject | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null
  const secrets = readSecrets()
  if (secrets.length === 0) return null
  const dot = token.lastIndexOf(".")
  if (dot <= 0) return null
  const encodedPayload = token.slice(0, dot)
  const encodedMac = token.slice(dot + 1)
  if (!BASE64URL.test(encodedPayload) || !BASE64URL.test(encodedMac)) return null

  const payload = Buffer.from(encodedPayload, "base64url").toString("utf8")
  // Only the canonical encoding is accepted (rejects stray bits and invalid UTF-8).
  if (Buffer.from(payload, "utf8").toString("base64url") !== encodedPayload) return null

  const given = Buffer.from(encodedMac, "base64url")
  // Canonical MAC encoding too: the last character's spare bits must be zero.
  if (given.toString("base64url") !== encodedMac) return null
  // Every configured key is checked (no early exit), each with a constant-time compare.
  let valid = false
  for (const secret of secrets) {
    const expected = mac(deriveKey(secret), payload)
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) valid = true
  }
  if (!valid) return null
  return parsePayload(payload)
}

/** The confirmation page a human opens from the email footer. */
/**
 * The heading /unsubscribe shows for a valid token. The send preflight looks
 * for it in the deployed page, so both read it from here.
 */
export const UNSUBSCRIBE_CONFIRM_HEADING = "Unsubscribe from Radaric announcements?"

export function buildUnsubscribeUrl(token: string): string {
  return `${getAppBaseUrl()}/unsubscribe?token=${encodeURIComponent(token)}`
}

/** The RFC 8058 one-click endpoint named in the List-Unsubscribe header. */
export function buildOneClickUnsubscribeUrl(token: string): string {
  return `${getAppBaseUrl()}/api/unsubscribe?token=${encodeURIComponent(token)}`
}

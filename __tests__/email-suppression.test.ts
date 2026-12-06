// @vitest-environment node

/**
 * RAD-444 — the announcements suppression list.
 *
 * Presence of a row is the opt-out. A user is suppressed by their user id or by
 * their address (case-insensitively, rows store it normalized). Recording is
 * idempotent: a second unsubscribe, or two racing ones, never throws and never
 * duplicates the user's row; an unsubscribe for a deleted account is a no-op.
 * Recipients are verified, active users with an address and no suppression.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeDb, type FakeDb } from "./fixtures/announcement-fake-db"

const holder = vi.hoisted(() => ({ fake: null as unknown as { db: Record<string, unknown> } }))

vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: (_t, prop: string) => holder.fake.db[prop] }),
}))

import {
  ANNOUNCEMENTS_LIST,
  getAnnouncementRecipients,
  isSuppressed,
  normalizeEmail,
  recordUnsubscribe,
} from "@/lib/email-suppression"

let fake: FakeDb

beforeEach(() => {
  fake = createFakeDb()
  holder.fake = fake as unknown as { db: Record<string, unknown> }
})

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Reader@Example.COM ")).toBe("reader@example.com")
  })
})

describe("isSuppressed", () => {
  it("is true for a row on the user's id", async () => {
    const u = fake.addUser({ email: "a@example.com" })
    fake.addSuppression({ userId: u.id })
    expect(await isSuppressed({ id: u.id, email: u.email })).toBe(true)
  })

  it("is true for a row on the user's address, whatever its casing", async () => {
    const u = fake.addUser({ email: "Reader@Example.com" })
    fake.addSuppression({ email: "reader@example.com" })
    expect(await isSuppressed({ id: u.id, email: u.email })).toBe(true)
    expect(await isSuppressed({ id: u.id, email: "  READER@example.COM" })).toBe(true)
  })

  it("is false with no matching row, and ignores other lists", async () => {
    const u = fake.addUser({ email: "a@example.com" })
    fake.addSuppression({ list: "digest", userId: u.id, email: "a@example.com" })
    fake.addSuppression({ userId: "someone-else", email: "b@example.com" })
    expect(await isSuppressed({ id: u.id, email: u.email })).toBe(false)
  })

  it("checks only the id when the user has no address", async () => {
    const u = fake.addUser({ email: null })
    expect(await isSuppressed({ id: u.id, email: null })).toBe(false)
    fake.addSuppression({ userId: u.id })
    expect(await isSuppressed({ id: u.id, email: null })).toBe(true)
  })
})

describe("recordUnsubscribe", () => {
  it("writes one row for a user, carrying the normalized address", async () => {
    const u = fake.addUser({ email: "Reader@Example.com" })
    await recordUnsubscribe({ kind: "user", userId: u.id }, "one_click")
    expect(fake.suppressions).toEqual([
      expect.objectContaining({ list: ANNOUNCEMENTS_LIST, userId: u.id, email: "reader@example.com", reason: "one_click" }),
    ])
  })

  it("is idempotent: a second call neither throws nor duplicates, and keeps the first row", async () => {
    const u = fake.addUser({ email: "a@example.com" })
    await recordUnsubscribe({ kind: "user", userId: u.id }, "one_click")
    const first = { ...fake.suppressions[0] }
    await expect(recordUnsubscribe({ kind: "user", userId: u.id }, "unsubscribe")).resolves.toBeUndefined()
    expect(fake.suppressions).toHaveLength(1)
    expect(fake.suppressions[0]).toEqual(first)
  })

  it("swallows a unique-violation race (P2002) as success", async () => {
    const u = fake.addUser({ email: "a@example.com" })
    fake.db.emailSuppression.upsert.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
    await expect(recordUnsubscribe({ kind: "user", userId: u.id }, "unsubscribe")).resolves.toBeUndefined()
  })

  it("rethrows any other database error", async () => {
    const u = fake.addUser({ email: "a@example.com" })
    fake.db.emailSuppression.upsert.mockRejectedValueOnce(new Error("connection lost"))
    await expect(recordUnsubscribe({ kind: "user", userId: u.id }, "unsubscribe")).rejects.toThrow("connection lost")
  })

  it("is a no-op for a deleted account", async () => {
    await expect(recordUnsubscribe({ kind: "user", userId: "gone" }, "unsubscribe")).resolves.toBeUndefined()
    expect(fake.suppressions).toEqual([])
  })

  it("writes a user row with a null address for an account without one", async () => {
    const u = fake.addUser({ email: null })
    await recordUnsubscribe({ kind: "user", userId: u.id }, "manual")
    expect(fake.suppressions).toEqual([expect.objectContaining({ userId: u.id, email: null, reason: "manual" })])
  })

  it("records a bare address once, normalized", async () => {
    await recordUnsubscribe({ kind: "email", email: " Someone@Example.com" }, "unsubscribe")
    await recordUnsubscribe({ kind: "email", email: "someone@example.com" }, "one_click")
    expect(fake.suppressions).toEqual([
      expect.objectContaining({ userId: null, email: "someone@example.com", reason: "unsubscribe" }),
    ])
  })
})

describe("getAnnouncementRecipients", () => {
  it("returns verified, active users with an address and no suppression, oldest first, normalized", async () => {
    const keep1 = fake.addUser({ email: "First@Example.com" })
    fake.addUser({ email: "unverified@example.com", emailVerified: null })
    fake.addUser({ email: "inactive@example.com", isActive: false })
    fake.addUser({ email: null })
    const byId = fake.addUser({ email: "by-id@example.com" })
    fake.addSuppression({ userId: byId.id })
    const byEmail = fake.addUser({ email: "By-Email@Example.com" })
    fake.addSuppression({ email: "by-email@example.com" })
    fake.addSuppression({ list: "digest", userId: keep1.id })
    const keep2 = fake.addUser({ email: "second@example.com" })

    const recipients = await getAnnouncementRecipients()

    expect(recipients).toEqual([
      { id: keep1.id, email: "first@example.com" },
      { id: keep2.id, email: "second@example.com" },
    ])
    expect(recipients.map((r) => r.id)).not.toContain(byEmail.id)
  })

  it("orders ties on createdAt by id so batches are stable", async () => {
    const at = new Date("2026-02-01T00:00:00Z")
    fake.addUser({ id: "b", email: "b@example.com", createdAt: at })
    fake.addUser({ id: "a", email: "a@example.com", createdAt: at })
    expect((await getAnnouncementRecipients()).map((r) => r.id)).toEqual(["a", "b"])
  })
})

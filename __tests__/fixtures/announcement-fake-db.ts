/**
 * RAD-444 — an in-memory stand-in for the three Prisma delegates the
 * announcement code touches (user, emailSuppression, announcementDelivery).
 *
 * It understands exactly the query shapes lib/email-suppression.ts and
 * lib/announcements/send.ts issue and throws on anything else, so a query that
 * changes shape fails the tests instead of silently matching nothing. Unique
 * violations surface as `{ code: "P2002" }` and a delivery for a missing user as
 * `{ code: "P2003" }`, like Prisma's known request errors. `updatedAt` moves on
 * every write, strictly increasing, like Prisma's @updatedAt.
 */
import { vi } from "vitest"

export type FakeUser = {
  id: string
  email: string | null
  isActive: boolean
  emailVerified: Date | null
  createdAt: Date
}
export type FakeSuppression = {
  id: string
  list: string
  userId: string | null
  email: string | null
  reason: string
  createdAt: Date
}
export type FakeDelivery = {
  id: string
  campaign: string
  userId: string | null
  email: string
  status: string
  resendId: string | null
  error: string | null
  attempts: number
  updatedAt: Date
}

type Where = Record<string, unknown>

function unsupported(what: string, arg: unknown): never {
  throw new Error(`fake db: unsupported ${what}: ${JSON.stringify(arg)}`)
}

function uniqueViolation(): Error {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
}

function pick<T extends Record<string, unknown>>(row: T, select?: Record<string, boolean>): Partial<T> {
  if (!select) return { ...row }
  const out: Partial<T> = {}
  for (const [k, on] of Object.entries(select)) if (on) (out as Record<string, unknown>)[k] = row[k]
  return out
}

/** Scalar filters used by the code under test: equality (Dates by time), `{ in }`, `{ not: null }`, `{ equals, mode: "insensitive" }`. */
function matchScalar(value: unknown, cond: unknown): boolean {
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime()
  if (cond === null || typeof cond !== "object") return value === cond
  const c = cond as Record<string, unknown>
  if ("in" in c && Array.isArray(c.in) && Object.keys(c).length === 1) return c.in.includes(value)
  if ("not" in c && c.not === null && Object.keys(c).length === 1) return value !== null && value !== undefined
  if ("equals" in c && c.mode === "insensitive" && typeof c.equals === "string") {
    return typeof value === "string" && value.toLowerCase() === c.equals.toLowerCase()
  }
  return unsupported("scalar filter", cond)
}

export function createFakeDb() {
  const users: FakeUser[] = []
  const suppressions: FakeSuppression[] = []
  const deliveries: FakeDelivery[] = []
  let seq = 0
  const nextId = (p: string) => `${p}_${++seq}`
  let tick = 0
  const nextUpdatedAt = () => new Date(Date.UTC(2026, 5, 1) + ++tick)

  function suppressionMatches(row: FakeSuppression, where: Where): boolean {
    for (const [k, cond] of Object.entries(where)) {
      if (k === "OR") {
        if (!(cond as Where[]).some((w) => suppressionMatches(row, w))) return false
      } else if (k === "list" || k === "userId" || k === "email") {
        if (!matchScalar(row[k], cond)) return false
      } else unsupported("emailSuppression where key", k)
    }
    return true
  }

  function userMatches(row: FakeUser, where: Where): boolean {
    for (const [k, cond] of Object.entries(where)) {
      if (k === "emailSuppressions") {
        const none = (cond as { none?: Where }).none ?? unsupported("relation filter", cond)
        const linked = suppressions.filter((s) => s.userId === row.id)
        if (linked.some((s) => suppressionMatches(s, none))) return false
      } else if (k === "id" || k === "email" || k === "isActive" || k === "emailVerified") {
        if (!matchScalar(row[k], cond)) return false
      } else unsupported("user where key", k)
    }
    return true
  }

  function deliveryByUnique(where: Where): FakeDelivery | undefined {
    const key = (where as { campaign_email?: { campaign: string; email: string } }).campaign_email
    if (!key) unsupported("announcementDelivery unique where", where)
    return deliveries.find((d) => d.campaign === key.campaign && d.email === key.email)
  }

  function deliveryMatches(row: FakeDelivery, where: Where): boolean {
    for (const [k, cond] of Object.entries(where)) {
      if (["campaign", "email", "status", "userId", "updatedAt", "attempts"].includes(k)) {
        if (!matchScalar(row[k as keyof FakeDelivery], cond)) return false
      } else unsupported("announcementDelivery where key", k)
    }
    return true
  }

  function applyDeliveryData(row: FakeDelivery, data: Record<string, unknown>) {
    for (const [k, v] of Object.entries(data)) {
      if (k === "attempts" && v && typeof v === "object") {
        const inc = (v as { increment?: number }).increment ?? unsupported("attempts update", v)
        row.attempts += inc
      } else if (["status", "resendId", "error", "userId"].includes(k)) {
        ;(row as Record<string, unknown>)[k] = v
      } else unsupported("announcementDelivery data key", k)
    }
    row.updatedAt = nextUpdatedAt()
  }

  const db = {
    user: {
      findUnique: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
        if (Object.keys(where).join() !== "id") unsupported("user.findUnique where", where)
        const row = users.find((u) => u.id === where.id)
        return row ? pick(row, select) : null
      }),
      findFirst: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
        const row = users.find((u) => userMatches(u, where))
        return row ? pick(row, select) : null
      }),
      findMany: vi.fn(
        async ({ where, select, orderBy }: { where: Where; select?: Record<string, boolean>; orderBy?: unknown }) => {
          const expected = JSON.stringify([{ createdAt: "asc" }, { id: "asc" }])
          if (JSON.stringify(orderBy) !== expected) unsupported("user.findMany orderBy", orderBy)
          return users
            .filter((u) => userMatches(u, where))
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
            .map((u) => pick(u, select))
        }
      ),
    },
    emailSuppression: {
      findFirst: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
        const row = suppressions.find((s) => suppressionMatches(s, where))
        return row ? pick(row, select) : null
      }),
      findMany: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) =>
        suppressions.filter((s) => suppressionMatches(s, where)).map((s) => pick(s, select))
      ),
      create: vi.fn(async ({ data }: { data: Partial<FakeSuppression> }) => {
        if (data.userId && suppressions.some((s) => s.list === (data.list ?? "announcements") && s.userId === data.userId)) {
          throw uniqueViolation()
        }
        const row: FakeSuppression = {
          id: nextId("sup"),
          list: data.list ?? "announcements",
          userId: data.userId ?? null,
          email: data.email ?? null,
          reason: data.reason ?? "unsubscribe",
          createdAt: new Date(),
        }
        suppressions.push(row)
        return row
      }),
      upsert: vi.fn(
        async ({ where, create, update }: { where: Where; create: Partial<FakeSuppression>; update: Record<string, unknown> }) => {
          const key = (where as { list_userId?: { list: string; userId: string } }).list_userId
          if (!key) unsupported("emailSuppression.upsert where", where)
          const existing = suppressions.find((s) => s.list === key.list && s.userId === key.userId)
          if (existing) {
            Object.assign(existing, update)
            return existing
          }
          return db.emailSuppression.create({ data: create })
        }
      ),
    },
    announcementDelivery: {
      findUnique: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
        const row = deliveryByUnique(where)
        return row ? pick(row, select) : null
      }),
      findMany: vi.fn(async ({ where, select }: { where: Where; select?: Record<string, boolean> }) =>
        deliveries.filter((d) => deliveryMatches(d, where)).map((d) => pick(d, select))
      ),
      create: vi.fn(async ({ data }: { data: Partial<FakeDelivery> }) => {
        if (deliveries.some((d) => d.campaign === data.campaign && d.email === data.email)) throw uniqueViolation()
        if (data.userId && !users.some((u) => u.id === data.userId)) {
          throw Object.assign(new Error("Foreign key constraint failed"), { code: "P2003" })
        }
        const row: FakeDelivery = {
          id: nextId("del"),
          campaign: data.campaign ?? unsupported("delivery without campaign", data),
          userId: data.userId ?? null,
          email: data.email ?? unsupported("delivery without email", data),
          status: data.status ?? unsupported("delivery without status", data),
          resendId: data.resendId ?? null,
          error: data.error ?? null,
          attempts: data.attempts ?? 1,
          updatedAt: nextUpdatedAt(),
        }
        deliveries.push(row)
        return row
      }),
      update: vi.fn(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const row = deliveryByUnique(where)
        if (!row) throw Object.assign(new Error("Record to update not found"), { code: "P2025" })
        applyDeliveryData(row, data)
        return row
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const rows = deliveries.filter((d) => deliveryMatches(d, where))
        for (const row of rows) applyDeliveryData(row, data)
        return { count: rows.length }
      }),
      count: vi.fn(async ({ where }: { where: Where }) => deliveries.filter((d) => deliveryMatches(d, where)).length),
    },
  }

  let userSeq = 0
  function addUser(partial: Partial<FakeUser> & { email: string | null }): FakeUser {
    userSeq++
    const row: FakeUser = {
      id: partial.id ?? `user_${userSeq}`,
      email: partial.email,
      isActive: partial.isActive ?? true,
      emailVerified: partial.emailVerified === undefined ? new Date("2026-01-01T00:00:00Z") : partial.emailVerified,
      // Distinct, increasing creation times so ordering is observable.
      createdAt: partial.createdAt ?? new Date(Date.UTC(2026, 0, 1, 0, 0, userSeq)),
    }
    users.push(row)
    return row
  }

  function addSuppression(partial: Partial<FakeSuppression>): FakeSuppression {
    const row: FakeSuppression = {
      id: nextId("sup"),
      list: partial.list ?? "announcements",
      userId: partial.userId ?? null,
      email: partial.email ?? null,
      reason: partial.reason ?? "unsubscribe",
      createdAt: partial.createdAt ?? new Date(),
    }
    suppressions.push(row)
    return row
  }

  function addDelivery(partial: Partial<FakeDelivery> & { campaign: string; email: string; status: string }): FakeDelivery {
    const row: FakeDelivery = {
      id: nextId("del"),
      userId: null,
      resendId: null,
      error: null,
      attempts: 1,
      updatedAt: nextUpdatedAt(),
      ...partial,
    }
    deliveries.push(row)
    return row
  }

  return { db, users, suppressions, deliveries, addUser, addSuppression, addDelivery }
}

export type FakeDb = ReturnType<typeof createFakeDb>

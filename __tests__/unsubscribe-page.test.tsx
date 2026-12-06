// @vitest-environment jsdom

/**
 * RAD-444 — /unsubscribe status page. It never writes: a valid token gets a
 * confirmation form posting to /api/unsubscribe; everything else is a status.
 */

import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

vi.mock("@/lib/db", () => ({ db: {} }))

import UnsubscribePage, { dynamic, metadata } from "@/app/unsubscribe/page"
import { createUnsubscribeToken } from "@/lib/unsubscribe-token"

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "page-test-secret")
  vi.stubEnv("NEXTAUTH_SECRET", "")
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

async function renderPage(params: { token?: string; status?: string }) {
  render(await UnsubscribePage({ searchParams: Promise.resolve(params) }))
}

describe("/unsubscribe", () => {
  it("is dynamic and kept out of search indexes", () => {
    expect(dynamic).toBe("force-dynamic")
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })

  it("asks for confirmation with a POST form for a valid token", async () => {
    const token = createUnsubscribeToken({ kind: "user", userId: "u1" })
    await renderPage({ token })

    expect(screen.getByRole("heading", { name: "Unsubscribe from Radaric announcements?" })).toBeInTheDocument()
    expect(
      screen.getByText(
        "We'll stop sending you product news and release announcements. Account emails, such as password resets, will still arrive."
      )
    ).toBeInTheDocument()
    const button = screen.getByRole("button", { name: "Unsubscribe" })
    const form = button.closest("form") as HTMLFormElement
    expect(form.getAttribute("method")).toBe("post")
    expect(form.getAttribute("action")).toBe("/api/unsubscribe")
    const hidden = form.querySelector('input[type="hidden"][name="token"]') as HTMLInputElement
    expect(hidden.value).toBe(token)
    expect(screen.queryByRole("link", { name: "Go to Radaric" })).toBeNull()
  })

  it.each([
    ["done", "You're unsubscribed", "We won't send you Radaric announcements anymore. Account emails, such as password resets, will still arrive."],
    ["invalid", "This link doesn't work", "The unsubscribe link is incomplete or damaged. Open it again from the email you received."],
    ["error", "Something went wrong", "We couldn't record your request. Try the link again in a minute."],
  ])("renders status=%s with its copy and a link home", async (status, title, body) => {
    await renderPage({ status })
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument()
    expect(screen.getByText(body)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Go to Radaric" })).toHaveAttribute("href", "/")
    expect(screen.queryByRole("button")).toBeNull()
  })

  it.each([
    ["an invalid token", { token: "garbage" }],
    ["no token and no status", {}],
    ["an unknown status", { status: "weird" }],
  ])("renders the invalid state for %s", async (_label, params) => {
    await renderPage(params)
    expect(screen.getByRole("heading", { name: "This link doesn't work" })).toBeInTheDocument()
    expect(screen.queryByRole("button")).toBeNull()
  })
})

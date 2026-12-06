/**
 * @vitest-environment jsdom
 *
 * Signup trial line — every hosted account starts with a 7-day Lite trial, so
 * "7 days free, no card required" shows near the primary CTA on `/` and on
 * `/signup` for every visitor, and the pricing section states the trial once
 * above the cards. A self-hosted install has no billing and shows none of it.
 */
import "@testing-library/jest-dom/vitest"
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, within } from "@testing-library/react"

vi.mock("next-auth/react", () => ({ signIn: vi.fn() }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  }),
}))

import { SignupForm } from "@/components/auth/signup-form"
import LandingPage from "@/app/page"
import SignupPage from "@/app/signup/page"

const LINE = /7 days free, no card required/i
const PRICING_LINE = /every hosted plan starts with a 7-day free trial of lite/i

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe("signup form trial line", () => {
  it("shows the line when the server says the trial applies", () => {
    render(<SignupForm oauth={{ google: false, apple: false }} trial />)
    expect(screen.getByText(LINE)).toBeInTheDocument()
  })

  it("shows nothing when it does not", () => {
    render(<SignupForm oauth={{ google: false, apple: false }} />)
    expect(screen.queryByText(LINE)).toBeNull()
  })
})

describe("/signup", () => {
  it("shows the line to every visitor, no ref needed", async () => {
    render(await SignupPage())
    expect(screen.getByText(LINE)).toBeInTheDocument()
  })

  it("hides it on a self-hosted install", async () => {
    vi.stubEnv("SELF_HOSTED", "true")
    render(await SignupPage())
    expect(screen.queryByText(LINE)).toBeNull()
  })
})

describe("landing", () => {
  it("shows the hero line to every visitor, no ref needed", async () => {
    render(await LandingPage())
    expect(screen.getByText(LINE)).toBeInTheDocument()
  })

  it("states the trial once above the pricing cards", async () => {
    render(await LandingPage())
    expect(screen.getAllByText(PRICING_LINE)).toHaveLength(1)
  })

  it("labels the Lite CTA as the trial and keeps Pro on Get started", async () => {
    render(await LandingPage())
    const lite = screen.getByText("$9").closest("[data-plan]") as HTMLElement
    const pro = screen.getByText("$59").closest("[data-plan]") as HTMLElement
    expect(within(lite).getByRole("link", { name: /start free trial/i })).toHaveAttribute("href", "/signup")
    expect(within(pro).getByRole("link", { name: /get started/i })).toHaveAttribute("href", "/signup")
  })
})

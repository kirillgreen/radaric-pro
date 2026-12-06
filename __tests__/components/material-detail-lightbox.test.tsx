/**
 * @vitest-environment jsdom
 */

/**
 * The reading view's images open full screen on click and close on the next
 * click (Kirill, 2026-12-06): the cover and every gallery image. The gallery
 * is one column, so each image renders at the article's full width.
 */

import "@testing-library/jest-dom/vitest"
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}))

import { MaterialDetailPage } from "@/components/materials/material-detail-page"

const COVER = "https://brand.example/uploads/cover.png"
const SECOND = "https://brand.example/uploads/second.jpg"
const THIRD = "https://brand.example/uploads/third.jpg"
const REEL = "https://brand.example/archives/reel.mp4"

function material(overrides: Record<string, unknown> = {}) {
  return {
    id: "mat-1",
    title: "Where to run from the AI wave",
    url: "https://brand.example/post",
    content: "Plain body copy.",
    publishedAt: new Date("2026-11-30T11:37:00Z"),
    thumbnailUrl: COVER,
    mediaUrls: [COVER, SECOND, THIRD, REEL],
    aiEvaluation: "APPROVED" as const,
    aiConfidence: 1,
    aiReasoning: null,
    userStatus: "NEW" as const,
    feed: { id: "feed-1", name: "Feed", type: "TELEGRAM" as const },
    feedbacks: [],
    ...overrides,
  }
}

function zoomButtons() {
  return screen.getAllByRole("button", { name: /open image full screen/i })
}

afterEach(cleanup)

describe("reading view image lightbox", () => {
  it("offers a full-screen button for the cover and each gallery image, never for a video", () => {
    render(<MaterialDetailPage material={material()} />)

    const sources = zoomButtons().map((b) => b.querySelector("img")?.getAttribute("src"))
    expect(sources).toEqual([COVER, SECOND, THIRD])
  })

  it("opens a gallery image full screen on click and closes it on the next click", async () => {
    render(<MaterialDetailPage material={material()} />)
    expect(screen.queryByTestId("image-lightbox")).toBeNull()

    fireEvent.click(zoomButtons()[1])

    const lightbox = await screen.findByTestId("image-lightbox")
    expect(lightbox.querySelector("img")).toHaveAttribute("src", SECOND)

    fireEvent.click(lightbox.querySelector("img")!)
    await waitFor(() => expect(screen.queryByTestId("image-lightbox")).toBeNull())
  })

  it("opens the cover full screen and closes it with Escape", async () => {
    render(<MaterialDetailPage material={material()} />)

    fireEvent.click(zoomButtons()[0])
    const lightbox = await screen.findByTestId("image-lightbox")
    expect(lightbox.querySelector("img")).toHaveAttribute("src", COVER)

    fireEvent.keyDown(lightbox, { key: "Escape" })
    await waitFor(() => expect(screen.queryByTestId("image-lightbox")).toBeNull())
  })

  it("keeps j/k inside the open lightbox, so the peek behind it never swaps posts", async () => {
    const onWindowKey = vi.fn()
    window.addEventListener("keydown", onWindowKey)
    try {
      render(<MaterialDetailPage material={material()} />)
      fireEvent.click(zoomButtons()[1])
      const lightbox = await screen.findByTestId("image-lightbox")

      fireEvent.keyDown(lightbox, { key: "j" })
      fireEvent.keyDown(lightbox, { key: "k" })

      expect(onWindowKey).not.toHaveBeenCalled()
      expect(screen.getByTestId("image-lightbox")).toBeInTheDocument()
    } finally {
      window.removeEventListener("keydown", onWindowKey)
    }
  })

  it("lays the gallery out in one column, never a two-up grid", () => {
    render(<MaterialDetailPage material={material()} />)

    const gallery = screen.getByText("Media (3)").nextElementSibling as HTMLElement
    expect(gallery.className).toMatch(/\bflex-col\b/)
    expect(gallery.className).not.toMatch(/grid-cols-2/)
  })

  it("never caps the cover image's height: it spans the column at its own aspect", () => {
    render(<MaterialDetailPage material={material()} />)

    const cover = zoomButtons()[0].querySelector("img")!
    expect(cover.className).toMatch(/\bw-full\b/)
    expect(cover.className).not.toMatch(/max-h-/)
  })

  it("gives the page cover its own superellipse top corners; the card never clips it with an arc", () => {
    const { container } = render(<MaterialDetailPage material={material()} />)

    const band = container.querySelector("[data-reading-hero]") as HTMLElement
    expect(band.className).toMatch(/\bsm:rounded-t-xl\b/)
    const card = band.parentElement!.closest("[class*='sm:rounded-xl']") as HTMLElement
    expect(card).not.toBeNull()
    expect(card.className).not.toMatch(/overflow-hidden/)
  })
})

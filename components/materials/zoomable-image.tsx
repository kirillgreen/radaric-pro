"use client"

/**
 * An image that opens full screen on click and closes on the next click
 * anywhere (or Escape). Used for the reading view's cover and gallery.
 *
 * Built on the Radix dialog so focus, Escape and scroll lock behave like every
 * other modal — and so a lightbox opened inside the side peek is the topmost
 * dismissable layer: closing it never closes the peek underneath.
 *
 * The overlay is black in both themes: a photo reads against black, and a
 * white backdrop in light mode would glare around a dark image.
 */

import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { cn } from "@/lib/utils"

type ZoomableImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src: string
  /** Classes for the trigger button that wraps the inline image. */
  triggerClassName?: string
}

export function ZoomableImage({
  src,
  alt,
  className,
  triggerClassName,
  ...imgProps
}: ZoomableImageProps) {
  const [open, setOpen] = React.useState(false)

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={alt ? `Open image full screen: ${alt}` : "Open image full screen"}
          className={cn(
            // Inset ring: the cover's wrapper clips overflow, so an outer ring
            // would vanish and keyboard focus would be invisible.
            "block w-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            triggerClassName
          )}
        >
          <img src={src} alt={alt ?? ""} className={className} {...imgProps} />
        </button>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className="fixed inset-0 z-[60] bg-black/92 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=open]:duration-[var(--dur-open)] data-[state=closed]:duration-[var(--dur-close)] motion-reduce:animate-none"
        />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          data-testid="image-lightbox"
          // The list's j/k listener sits on window: keep every key but Escape
          // (Radix handles it on document, before this) inside the lightbox,
          // or j/k would swap the post — and unmount the lightbox — behind it.
          onKeyDown={(event) => {
            if (event.key !== "Escape") event.stopPropagation()
          }}
          // React events bubble through portals: stop the click here so the
          // article (or the peek) the lightbox was opened from never sees it.
          onClick={(event) => {
            event.stopPropagation()
            setOpen(false)
          }}
          className="fixed inset-0 z-[60] flex cursor-zoom-out items-center justify-center p-[max(0.5rem,env(safe-area-inset-top))_max(0.5rem,env(safe-area-inset-right))_max(0.5rem,env(safe-area-inset-bottom))_max(0.5rem,env(safe-area-inset-left))] sm:p-6 outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95 data-[state=open]:duration-[var(--dur-open)] data-[state=open]:ease-[var(--ease-snap)] data-[state=closed]:duration-[var(--dur-close)] data-[state=closed]:ease-[var(--ease-exit)] motion-reduce:animate-none"
        >
          <DialogPrimitive.Title className="sr-only">{alt || "Image"}</DialogPrimitive.Title>
          <img
            src={src}
            alt={alt ?? ""}
            className="max-h-full max-w-full object-contain select-none"
            draggable={false}
          />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

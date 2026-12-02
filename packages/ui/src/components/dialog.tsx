"use client";

import * as React from "react";
import { XIcon } from "lucide-react";
import * as DialogPrimitive from "@radix-ui/react-dialog";

import { cn } from "@onecli/ui/lib/utils";
import { Button } from "@onecli/ui/components/button";

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-[#0e1726]/35 backdrop-blur-[2px]",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
}) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        // LOCAL DEVIATIONS from upstream shadcn (two segments here, plus
        // `wrap-anywhere` on `DialogTitle` and `DialogDescription`; re-apply
        // all after a `shadcn add dialog`):
        //
        // 1. `max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain`.
        //    Upstream bounds only the WIDTH, so a dialog whose content
        //    outgrows the viewport centers itself around the midpoint and
        //    hangs off both ends — and because it is `fixed`, the page cannot
        //    scroll to it either: the title and the footer buttons become
        //    literally unreachable. This is the floor that keeps every dialog
        //    operable. Dialogs with a known-long region should still lay
        //    themselves out as `flex flex-col` + `DialogBody` (below), which
        //    keeps the header, footer, and close button pinned while only the
        //    body scrolls; `cn` lets those override the `grid`/`max-h` here.
        //
        // 2. `grid-cols-1`: one column of `minmax(0, 1fr)`, so the column is
        //    exactly the dialog's width. Upstream leaves the grid's column
        //    implicit (`auto`), and a grid item's minimum width is its
        //    content's: one line that does not wrap (a `truncate`d command,
        //    a long name in a flex row) widened the column past the dialog,
        //    so that line could never truncate, and with (1)'s overflow the
        //    whole dialog scrolled sideways, its buttons and the close button
        //    off to one side. Bounded, every child gets the dialog's width
        //    and its own `truncate` / `min-w-0` / `break-words` work.
        className={cn(
          "bg-card data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-[0.97] data-[state=closed]:zoom-out-[0.97] fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] grid-cols-1 gap-4 overflow-y-auto overscroll-contain rounded-xl border p-6 shadow-lg duration-200 outline-none sm:max-w-lg",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "flex shrink-0 flex-col gap-2 text-center sm:text-left",
        className,
      )}
      {...props}
    />
  );
}

/**
 * LOCAL ADDITION (not upstream shadcn; keep after a `shadcn add dialog`): a
 * dialog that IS the viewport. The same portal, overlay, focus trap, Esc
 * and `aria-modal` as `DialogContent`, with none of the centred card: the
 * content fills the screen over a dark scrim and lays its own stage out.
 * For the few surfaces that take the whole room (a live screen, a media
 * viewer); everything else stays a `DialogContent`.
 */
const DialogStage = ({
  className,
  overlayClassName,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  overlayClassName?: string;
}) => {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay
        className={cn(
          "bg-black/80 backdrop-blur-sm motion-reduce:animate-none",
          overlayClassName,
        )}
      />
      <DialogPrimitive.Content
        data-slot="dialog-stage"
        className={cn(
          "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 flex outline-none duration-200 motion-reduce:animate-none",
          className,
        )}
        {...props}
      >
        {children}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
};

/**
 * The scrolling middle of a dialog whose content can outgrow the viewport.
 *
 * Use inside a `flex flex-col` DialogContent: the frame then stays put and
 * only this region scrolls, so the title, the close button, and the footer
 * actions never leave the screen. `min-h-0` is load-bearing — without it a
 * flex child refuses to shrink below its content and the scrollbar never
 * appears. A plain div, not ScrollArea: a Radix viewport under a max-h
 * parent clips silently.
 */
function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-body"
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overscroll-contain",
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex shrink-0 flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      // LOCAL DEVIATION (re-apply after a `shadcn add dialog`): `wrap-anywhere`
      // here and on `DialogDescription`, so a name with no space in it (an
      // id, a token-shaped name) wraps inside the dialog instead of running
      // past it and scrolling the dialog sideways.
      className={cn(
        "text-lg leading-none font-semibold wrap-anywhere",
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm wrap-anywhere", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogStage,
  DialogTitle,
  DialogTrigger,
};

"use client";

import { useId, useState } from "react";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { NotGranted } from "./permissions-draft";
import { NAMES_SHOWN, notGrantedWords } from "./service-words";

export interface MissingPermissionsNoteProps {
  notGranted: NotGranted;
  /** What to do about it, on the right: the button that adds them. Null
   *  on a screen with none to offer. */
  action: ReactNode;
  /** The app's name, when the permissions are set there and not ticked
   *  when connecting (`notGrantedWords`). */
  setAt?: string | null;
  /** With `setAt`: the app is signed in to. */
  signsIn?: boolean;
  /** What to change at `setAt`, for a key that is not given a permission. */
  change?: string | null;
}

/**
 * The note over a connection's tools: which permissions the person did not
 * give the app, and what that means. It opens to show what each permission
 * would add (the tools that are not listed below), so the person can see
 * what they get before they sign in again. Closed until asked: the list can
 * be long. A note with nothing to show does not open.
 */
export const MissingPermissionsNote = ({
  notGranted,
  action,
  setAt = null,
  signsIn = false,
  change = null,
}: MissingPermissionsNoteProps) => {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { title, detail } = notGrantedWords({
    names: notGranted.names,
    setAt,
    signsIn,
    change,
  });
  // Every name, when the title holds only the first few of them.
  const listed =
    notGranted.adds.length > 0
      ? notGranted.adds
      : notGranted.names.length > NAMES_SHOWN
        ? notGranted.names.map((name) => ({ name, tools: [] }))
        : [];
  const opens = listed.length > 0;
  const words = (
    <span className="min-w-0">
      <span className="block text-sm font-medium">{title}</span>
      <span className="text-muted-foreground block text-xs">{detail}</span>
    </span>
  );
  return (
    <div className="border">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5">
        {opens ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((was) => !was)}
            className="focus-visible:ring-ring flex min-w-0 flex-1 basis-60 items-start gap-2 text-left outline-none focus-visible:ring-2"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "text-muted-foreground mt-0.5 size-4 shrink-0 transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            {words}
          </button>
        ) : (
          <div className="min-w-0 flex-1 basis-60">{words}</div>
        )}
        {action}
      </div>
      {opens && open ? (
        <div id={listId} className="space-y-3 border-t px-3 py-2.5">
          {listed.map((permission, at) => (
            // By place: two permissions of an app can share a name.
            <div key={at}>
              <p className="text-muted-foreground text-xs">
                {permission.name}
                {permission.tools.length > 0 ? ":" : null}
              </p>
              {permission.tools.length > 0 ? (
                <ul className="mt-1 space-y-0.5 text-sm">
                  {permission.tools.map((tool) => (
                    <li key={tool}>{tool}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

"use client";

import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
import { cn } from "@onecli/ui/lib/utils";
import type { App } from "@/lib/api/v2-apps";
import { AppIcon } from "./app-icon";

export interface AppTileProps {
  app: App;
  onPick: (app: App) => void;
  /** This tile is the one picked: drawn with the brand ring. */
  picked?: boolean;
  disabled?: boolean;
  /** Where the OAuth app this app waits for is added, for a person who may. */
  setupHref?: string;
}

const TILE =
  "bg-card flex h-full w-full items-center gap-2.5 rounded-lg border px-3.5 py-3 text-left";

/**
 * One app of the catalogue. An app whose sign-in cannot start yet says
 * "Needs setup" under its name, in quiet words (not by its dim color
 * alone), and is not a button: there is nothing to press. For a person who
 * may add the missing OAuth app, it is a link to the page where that is
 * done. A long name takes a second line rather than being cut.
 */
export const AppTile = ({
  app,
  onPick,
  picked = false,
  disabled = false,
  setupHref,
}: AppTileProps) => {
  // `hint` follows "Needs setup" for a screen reader: what pressing does.
  const inside = (hint: React.ReactNode = null) => (
    <>
      <AppIcon icon={app.icon} darkIcon={app.darkIcon} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium break-words">{app.name}</span>
        {app.setup === "needs_setup" ? (
          <span className="text-muted-foreground text-xs">
            {/* The name and the words sit in separate boxes: read
                together they would run into one word. */}
            <span className="sr-only">,</span> Needs setup
            {hint}
          </span>
        ) : app.database ? (
          <Badge variant="outline" className="w-fit">
            Database
          </Badge>
        ) : null}
      </span>
    </>
  );

  if (app.setup === "needs_setup")
    return setupHref ? (
      <Link
        href={setupHref}
        // Named by its words, so the name holds what is seen (WCAG 2.5.3).
        className={cn(
          TILE,
          "text-muted-foreground hover:bg-accent/50 focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2",
        )}
      >
        {inside(
          <span className="sr-only">: add its OAuth app in Settings</span>,
        )}
      </Link>
    ) : (
      <div className={cn(TILE, "text-muted-foreground")}>{inside()}</div>
    );

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={picked}
      onClick={() => onPick(app)}
      className={cn(
        TILE,
        "hover:bg-accent/50 focus-visible:ring-ring cursor-pointer transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50",
        picked && "border-brand ring-brand bg-brand/5 ring-1",
      )}
    >
      {inside()}
    </button>
  );
};

import { BookOpen, CircleHelp } from "lucide-react";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { TOUCH_ROW_CLASS } from "@/lib/components/touch-target-classes";
import { ScreensAccountMenuSkeleton } from "./screens-account-menu-skeleton";
import { SCREENS_NAV_IDS } from "./screens-nav";

/**
 * The sidebar before it can draw itself, as wide as it is and from a
 * tablet up, as it is: the logo, one line per page row, and the account
 * menu at its foot. Hidden from a screen reader: the page around it says
 * it is loading.
 */
export const ScreensSidebarSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-sidebar hidden w-64 shrink-0 flex-col gap-2 border-r p-2 md:flex"
  >
    <Skeleton className="m-2 h-6 w-24" />
    <div className="flex flex-col gap-1 p-2">
      {/* One line per page row, so the rows land where these sat. */}
      {SCREENS_NAV_IDS.map((id) => (
        <Skeleton key={id} className={cn("h-8 w-full", TOUCH_ROW_CLASS)} />
      ))}
    </div>
    {/* The footer: Docs and Help, then the account button, as tall as
        the real ones (Docs and Help 44px on a touch screen). */}
    <div className="mt-auto flex flex-col gap-3 p-2 pb-6">
      <div className="grid grid-cols-2 gap-2">
        <ButtonSkeleton
          label="Docs"
          icon={BookOpen}
          size="sm"
          outline
          className={TOUCH_ROW_CLASS}
        />
        <ButtonSkeleton
          label="Help"
          icon={CircleHelp}
          size="sm"
          outline
          className={TOUCH_ROW_CLASS}
        />
      </div>
      <ScreensAccountMenuSkeleton />
    </div>
  </div>
);

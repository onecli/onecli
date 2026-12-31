import type { ReactNode } from "react";
import { Button } from "@onecli/ui/components/button";
import type { Service } from "@/lib/api/v2-services";

export interface KeyPermissionsActionsProps {
  /** Reads them again (`RefreshPermissionsButton`). */
  refresh: ReactNode;
  /** Where the key's permissions are set at the app. An app with no page to
   *  send the person to has no link. */
  keyPermissions: Pick<
    NonNullable<Service["keyPermissions"]>,
    "page" | "linkText"
  >;
}

/**
 * What to do about a key's missing permissions. A key's permissions are
 * not ticked here: they are set at its app. So the link opens the app, on
 * the place where they are set, and the small button before it reads them
 * again once they are.
 */
export const KeyPermissionsActions = ({
  refresh,
  keyPermissions: { page, linkText },
}: KeyPermissionsActionsProps) => (
  <div className="flex shrink-0 items-center gap-2">
    {refresh}
    {page ? (
      <Button asChild size="sm" className="touch-reach">
        <a href={page} target="_blank" rel="noreferrer">
          {linkText ?? "Add permissions"}
        </a>
      </Button>
    ) : null}
  </div>
);

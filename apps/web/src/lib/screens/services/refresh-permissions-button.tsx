"use client";

import { RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { useRefreshServicePermissions } from "@/hooks/use-services";
import { V2ApiError } from "@/lib/api/v2-client";

export interface RefreshPermissionsButtonProps {
  serviceId: string;
  /** The app's name, for the words: "AWS". */
  appName: string;
  ref?: React.Ref<HTMLButtonElement>;
}

/** Why the permissions were not read. Nothing changed in any of them. */
const problemOf = (error: unknown, appName: string): string => {
  const status = error instanceof V2ApiError ? error.status : null;
  if (status === 429)
    return "This key's permissions are already being read. Try again in a moment.";
  // The app was asked and did not say. Asking again helps only when it was
  // out of reach, so the other reason is named too.
  if (status === 503)
    return `${appName} did not say what this key can do. The key may not be allowed to read its own permissions.`;
  return `Could not read this key's permissions from ${appName}. Try again in a moment.`;
};

/**
 * Reads again from its app what a service's key may do. A key's
 * permissions are set at the app and can change there at any time, so the
 * button is there whether or not something is missing now.
 */
export const RefreshPermissionsButton = ({
  serviceId,
  appName,
  ref,
}: RefreshPermissionsButtonProps) => {
  const refresh = useRefreshServicePermissions();
  const press = () => {
    if (refresh.isPending) return;
    // By the promise, not `mutate`'s own callbacks: a refresh that finds
    // nothing missing takes the note away with this button in it, and those
    // are not called for a component that is gone.
    void refresh.mutateAsync(serviceId).then(
      () => toast.success(`${appName} permissions refreshed`),
      (error: unknown) => toast.error(problemOf(error, appName)),
    );
  };
  return (
    <Button
      ref={ref}
      variant="outline"
      size="icon-sm"
      className="touch-reach aria-disabled:pointer-events-none aria-disabled:opacity-50"
      aria-label="Refresh permissions"
      title="Refresh permissions"
      // Not `disabled`: the browser takes the keyboard off a button that is.
      aria-disabled={refresh.isPending}
      onClick={press}
    >
      <RotateCw
        aria-hidden="true"
        className={cn(
          refresh.isPending && "animate-spin motion-reduce:animate-none",
        )}
      />
    </Button>
  );
};

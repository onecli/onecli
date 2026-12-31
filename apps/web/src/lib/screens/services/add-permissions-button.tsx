"use client";

import { Button } from "@onecli/ui/components/button";
import type { Service } from "@/lib/api/v2-services";
import { useReconnect } from "./use-reconnect";

/** What the sign-in needs of the service. */
export type AddPermissionsService = Pick<
  Service,
  "id" | "name" | "app" | "vaultId"
>;

export interface AddPermissionsButtonProps {
  service: AddPermissionsService;
  /** The app's name from the catalogue, for the sign-in's words. Null
   *  while it is not known: the service's own name stands in. */
  appName: string | null;
  /** The app's sign-in asks for nothing: its permissions are set on the
   *  app at its provider, and signing in again only reads them. */
  setAtApp?: boolean;
}

/**
 * Add permissions, for an app the person signs in to: the sign-in again,
 * for the same connection, where they tick what they left out. The
 * permissions are read again each time the window says it is done. Where
 * the sign-in has nothing to tick (`setAtApp`) it adds none itself, so the
 * button says what it does: Reconnect. An app given keys has
 * `KeyPermissionsActions` in its place.
 */
export const AddPermissionsButton = ({
  service,
  appName,
  setAtApp = false,
}: AddPermissionsButtonProps) => {
  const verb = setAtApp ? "Reconnect" : "Add permissions";
  const { start, dialog } = useReconnect({
    service,
    appName,
    signsIn: true,
    verb,
  });
  return (
    <>
      {/* Filled: it is the one thing to do about the note it sits in. */}
      <Button
        size="sm"
        className="touch-reach shrink-0"
        onClick={(event) => start?.(event.currentTarget)}
      >
        {verb}
      </Button>
      {dialog}
    </>
  );
};

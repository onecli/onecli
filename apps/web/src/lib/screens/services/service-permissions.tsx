"use client";

import { useLayoutEffect, useRef } from "react";
import {
  useServicePermissions,
  useSaveServicePermissions,
} from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { ServiceLimit } from "@private/service-limit";
import {
  ServicePermissionsEditor,
  type ServicePermissionsEditorProps,
} from "./service-permissions-editor";
import {
  AddPermissionsButton,
  type AddPermissionsService,
} from "./add-permissions-button";
import { KeyPermissionsActions } from "./key-permissions-actions";
import { RefreshPermissionsButton } from "./refresh-permissions-button";

type PermissionsService = AddPermissionsService &
  Pick<Service, "kind" | "permissionSummary" | "keyPermissions">;

export interface ServicePermissionsProps extends Pick<
  ServicePermissionsEditorProps<unknown>,
  "vaultName" | "layout" | "onCancel" | "lead"
> {
  service: PermissionsService;
  /** The app's name from the catalogue, for the sign-in's words. Null
   *  while it is not known: the service's own name stands in. */
  appName: string | null;
  /** The app connects with a sign-in. False for one given its keys in a
   *  form: its permissions are set at the app, and read again from it.
   *  Null while it is not known: what is offered goes by the app alone. */
  signsIn: boolean | null;
}

/** What agents may do with one of a vault's own services. */
export const ServicePermissions = ({
  service,
  appName,
  signsIn,
  vaultName,
  layout,
  onCancel,
  lead,
}: ServicePermissionsProps) => {
  const permissions = useServicePermissions(service.id);
  const save = useSaveServicePermissions();
  const isApp = service.kind === "app";
  const name = appName ?? service.name;
  // An app given a key, which can say again what the key may do. The list's
  // row says it too, so the buttons are there from the click: one that came
  // later would move the tools.
  const { keyPermissions } = service;
  // The note says where to add what is missing, by the app's name: it waits
  // to know the app, so its words never change under the reader.
  const noteWaits =
    isApp && signsIn === null && service.permissionSummary.missingPermissions;
  // The one refresh button is in the note, or beside the panel's first line
  // when nothing is missing. A refresh that changes which takes the pressed
  // one away, and the keyboard with it: it goes to the one drawn instead.
  // Before the paint, so the panel does not take the keyboard first.
  const refreshButton = useRef<HTMLButtonElement>(null);
  const missing = permissions.data
    ? (permissions.data.notGranted ?? []).length > 0
    : null;
  const wasMissing = useRef(missing);
  useLayoutEffect(() => {
    const was = wasMissing.current;
    wasMissing.current = missing;
    const lost =
      document.activeElement === null ||
      document.activeElement === document.body;
    if (was !== null && was !== missing && lost) refreshButton.current?.focus();
  }, [missing]);
  const refresh = keyPermissions ? (
    <RefreshPermissionsButton
      ref={refreshButton}
      serviceId={service.id}
      appName={name}
    />
  ) : undefined;
  return (
    <ServicePermissionsEditor
      service={service}
      vaultName={vaultName}
      permissions={{
        ...permissions,
        isPending: permissions.isPending || noteWaits,
      }}
      save={save}
      input={(write) => ({ id: service.id, write })}
      layout={layout}
      onCancel={onCancel}
      lead={lead}
      limit={isApp ? <ServiceLimit service={service} /> : undefined}
      addPermissions={
        keyPermissions ? (
          <KeyPermissionsActions
            refresh={refresh}
            keyPermissions={keyPermissions}
          />
        ) : isApp && signsIn !== false ? (
          <AddPermissionsButton
            service={service}
            appName={appName}
            setAtApp={permissions.data?.grantSetAtApp === true}
          />
        ) : undefined
      }
      refresh={refresh}
      // The app's own name or none: the service's can be an account's.
      permissionsSetAt={keyPermissions || signsIn === false ? appName : null}
      permissionsChange={keyPermissions?.change}
      appName={appName}
    />
  );
};

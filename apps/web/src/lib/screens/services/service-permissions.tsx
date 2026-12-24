"use client";

import {
  useServicePermissions,
  useSaveServicePermissions,
} from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import {
  ServicePermissionsEditor,
  type ServicePermissionsEditorProps,
} from "./service-permissions-editor";

export interface ServicePermissionsProps extends Pick<
  ServicePermissionsEditorProps<unknown>,
  "vaultName" | "layout" | "onCancel"
> {
  service: Pick<Service, "id" | "kind" | "name" | "permissionSummary">;
}

/** What agents may do with one of a vault's own services. */
export const ServicePermissions = ({
  service,
  vaultName,
  layout,
  onCancel,
}: ServicePermissionsProps) => {
  const permissions = useServicePermissions(service.id);
  const save = useSaveServicePermissions();
  return (
    <ServicePermissionsEditor
      service={service}
      vaultName={vaultName}
      permissions={permissions}
      save={save}
      input={(write) => ({ id: service.id, write })}
      layout={layout}
      onCancel={onCancel}
    />
  );
};

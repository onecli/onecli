"use client";

import { useItemPermissions, useSaveItemPermissions } from "@/hooks/use-items";
import type { Item } from "@/lib/api/v2-items";
import {
  ItemPermissionsEditor,
  type ItemPermissionsEditorProps,
} from "./item-permissions-editor";

export interface ItemPermissionsProps extends Pick<
  ItemPermissionsEditorProps<unknown>,
  "vaultName" | "layout" | "onCancel"
> {
  item: Pick<Item, "id" | "kind" | "name">;
}

/** What agents may do with one of a vault's own items. */
export const ItemPermissions = ({
  item,
  vaultName,
  layout,
  onCancel,
}: ItemPermissionsProps) => {
  const permissions = useItemPermissions(item.id);
  const save = useSaveItemPermissions();
  return (
    <ItemPermissionsEditor
      item={item}
      vaultName={vaultName}
      permissions={permissions}
      save={save}
      input={(write) => ({ id: item.id, write })}
      layout={layout}
      onCancel={onCancel}
    />
  );
};

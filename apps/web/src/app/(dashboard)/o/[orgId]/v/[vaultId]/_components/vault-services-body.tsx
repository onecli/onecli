"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { PageHeader } from "@dashboard/page-header";
import { Button } from "@onecli/ui/components/button";
import { useOpenFromLink } from "@/hooks/use-open-from-link";
import { useOrgApps } from "@/hooks/use-org-apps";
import type { Vault } from "@/lib/api/v2-vaults";
import { GitHubOrgAccessDialog } from "@/lib/screens/services/github-org-access-dialog";
import { readVaultLink } from "@/lib/dashboard/vault-link";
import { AddServiceDialog } from "@/lib/screens/add-service/add-service-dialog";
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";
import { ownAppLink } from "@/lib/screens/add-service/own-app-links";
import { SourcesSheet } from "@/lib/screens/sources/sources-sheet";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { VaultSharedServices } from "@private/vault-shared-services";
import { DeletedServicesDialog } from "./deleted-services-dialog";
import { serviceKindFrom } from "./service-kind-words";
import { VaultServices } from "./vault-services";

/** What `?add=` asks Add service to open on, read as the short link is. */
const startFrom = (
  params: Pick<URLSearchParams, "get">,
): AddServiceStart | null => {
  const ask = readVaultLink({
    get: (key) => (key === "add" ? params.get("add") : null),
  });
  // A GitHub organization's refusal has its own steps, not Add service.
  if (orgAccessFrom(params) !== null) return null;
  if (ask.kind === "add_app") return { app: ask.app };
  if (ask.kind === "add_host") return { host: ask.host };
  return null;
};

/** `?add=github&org_access=<org>`: the organization that refused GitHub,
 *  its shape checked as the short link checks it. Else null. */
const orgAccessFrom = (params: Pick<URLSearchParams, "get">): string | null => {
  const ask = readVaultLink(params);
  return ask.kind === "add_app" ? ask.orgAccess : null;
};

export const VaultServicesBody = ({
  orgId,
  vault,
}: {
  orgId: string;
  vault: Vault;
}) => {
  const params = useSearchParams();
  const cursor = params.get("cursor") || null;
  const kind = serviceKindFrom(params.get("kind"));
  const { id: vaultId, name, logoUrl, color } = vault;

  // The link's ask is for the opening it caused. The next Add service
  // starts empty.
  const [start, setStart] = useState(() => startFrom(params));
  const [addOpen, setAddOpen] = useState(start !== null);
  // The link's organization, for the opening it caused.
  const [orgAccess, setOrgAccess] = useState(() => orgAccessFrom(params));
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [deletedOpen, setDeletedOpen] = useState(false);
  // Read once Add service is open, for its answer alone: a person the API
  // refuses gets no list, and so no link to an app's OAuth app settings.
  const ownApps = useOrgApps({ enabled: addOpen });
  // The dialogs open from a button. When they close, the keyboard goes
  // back to it.
  const opener = useRef<HTMLElement | null>(null);
  const addService = (from: HTMLElement, at: AddServiceStart | null = null) => {
    opener.current = from;
    setStart(at);
    setAddOpen(true);
  };
  // Get started's link opens Add service too (`?new=1`), empty. No button
  // opened it, so the keyboard goes where the dialog leaves it.
  useOpenFromLink(() => {
    opener.current = null;
    setStart(null);
    setAddOpen(true);
  });
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Services"
        action={
          <div className="flex items-center gap-2">
            <VaultRowMenu
              name={name}
              onRecentlyDeleted={(from) => {
                opener.current = from;
                setDeletedOpen(true);
              }}
              onSources={(from) => {
                opener.current = from;
                setSourcesOpen(true);
              }}
            />
            <Button
              variant="brand"
              onClick={(event) => addService(event.currentTarget)}
            >
              <Plus aria-hidden="true" />
              Add service
            </Button>
          </div>
        }
      />
      <VaultServices
        orgId={orgId}
        vaultId={vaultId}
        vaultName={name}
        cursor={cursor}
        kind={kind}
        onAddService={addService}
      />
      <VaultSharedServices vault={{ id: vaultId, name }} />

      <AddServiceDialog
        vault={{ id: vaultId, name, logoUrl, color }}
        open={addOpen}
        onOpenChange={(next) => {
          setAddOpen(next);
          if (!next) setStart(null);
        }}
        onCloseAutoFocus={returnFocus}
        start={start ?? undefined}
        ownAppLink={(appId) => ownAppLink(orgId, ownApps.data, appId)}
      />
      <GitHubOrgAccessDialog
        org={orgAccess}
        onClose={() => setOrgAccess(null)}
      />
      <DeletedServicesDialog
        vault={{ id: vaultId, name }}
        open={deletedOpen}
        onOpenChange={setDeletedOpen}
        onCloseAutoFocus={returnFocus}
      />
      <SourcesSheet
        vault={{ id: vaultId, name }}
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

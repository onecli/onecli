"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { PageHeader } from "@dashboard/page-header";
import { Button } from "@onecli/ui/components/button";
import { useOpenFromLink } from "@/hooks/use-open-from-link";
import { useOrgApps } from "@/hooks/use-org-apps";
import type { RequestedService } from "@/lib/api/v2-requested-services";
import type { Vault } from "@/lib/api/v2-vaults";
import { giveFocusBack } from "@/lib/focus-back";
import { GitHubOrgAccessDialog } from "@/lib/screens/services/github-org-access-dialog";
import { readVaultLink } from "@/lib/dashboard/vault-link";
import { AddServiceDialog } from "@/lib/screens/add-service/add-service-dialog";
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";
import { addStartOf } from "@/lib/screens/add-service/add-start";
import { ownAppLink } from "@/lib/screens/add-service/own-app-links";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { VaultSharedServices } from "@private/vault-shared-services";
import { DeletedServicesDialog } from "./deleted-services-dialog";
import { RequestedServicesCard } from "./requested-services-card";
import { serviceKindTab } from "./service-kind-words";
import { useServicesListPlace } from "./services-list-place";
import { VaultServices } from "./vault-services";

/** What `?add=` asks Add service to open on, read as the short link is. */
const startFrom = (
  params: Pick<URLSearchParams, "get">,
): AddServiceStart | null => {
  // A GitHub organization's refusal has its own steps, not Add service.
  if (orgAccessFrom(params) !== null) return null;
  return addStartOf(params.get("add"));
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
  requested,
}: {
  orgId: string;
  vault: Vault;
  /** What the person's agent asked for and the vault lacks. */
  requested: readonly RequestedService[];
}) => {
  const params = useSearchParams();
  const { cursor, kind, source } = useServicesListPlace();
  const { id: vaultId, name, logoUrl, color } = vault;

  // The link's ask is for the opening it caused. The next Add service
  // starts empty.
  const [start, setStart] = useState(() => startFrom(params));
  const [addOpen, setAddOpen] = useState(start !== null);
  // The link's organization, for the opening it caused.
  const [orgAccess, setOrgAccess] = useState(() => orgAccessFrom(params));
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
  // Get started's link opens Add service too (`?new=1`), on the tab of the
  // list's kind, as that kind's own Add button does: `?kind=llm_key&new=1`
  // opens the LLM key tab. No button opened it, so the keyboard goes where
  // the dialog leaves it.
  useOpenFromLink(() => {
    opener.current = null;
    setStart(serviceKindTab(kind).add.start);
    setAddOpen(true);
  });
  const returnFocus = (event: Event) => giveFocusBack(event, opener.current);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Services" about="services" />
      {requested.length > 0 ? (
        <RequestedServicesCard
          vaultId={vaultId}
          services={requested}
          onAdd={addService}
        />
      ) : null}
      <VaultServices
        orgId={orgId}
        vaultId={vaultId}
        vaultName={name}
        sessionCount={vault.sessionCount}
        cursor={cursor}
        kind={kind}
        source={source}
        onAddService={addService}
        // The page's own controls, at the end of the kinds' line.
        actions={
          <>
            <VaultRowMenu
              name={name}
              onRecentlyDeleted={(from) => {
                opener.current = from;
                setDeletedOpen(true);
              }}
            />
            <Button
              variant="brand"
              // Opens where the list is: on API keys, the API key tab.
              onClick={(event) =>
                addService(event.currentTarget, serviceKindTab(kind).add.start)
              }
            >
              <Plus aria-hidden="true" />
              Add service
            </Button>
          </>
        }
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
    </div>
  );
};

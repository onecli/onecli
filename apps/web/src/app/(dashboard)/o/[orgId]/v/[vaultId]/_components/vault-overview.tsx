"use client";

import { vaultActivityHref } from "@/lib/screens/activity/log-href";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { PageAbout } from "@dashboard/page-about";
import {
  useLiveSessionCount,
  useRequestsToday,
  useVaultServiceCount,
} from "@/hooks/use-vault-numbers";
import type { Vault } from "@/lib/api/v2-vaults";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { giveFocusBack } from "@/lib/focus-back";
import { vaultsPath } from "@/lib/navigation";
import { ActivityTable } from "@/lib/screens/activity/activity-table";
import { WaitingBox } from "@/lib/screens/activity/waiting-box";
import { failedToShow, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { NewSessionDialog } from "@/lib/screens/sessions/new-session";
import { DeleteVaultDialog } from "@/lib/screens/vaults/delete-vault-dialog";
import { EditableVaultTile } from "@/lib/screens/vaults/editable-vault-tile";
import { RenameVaultDialog } from "@/lib/screens/vaults/rename-vault-dialog";
import { useVaultImage } from "@/lib/screens/vaults/use-vault-image";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { VaultShare } from "@private/vault-share";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { McpAddressCard } from "./mcp-address-card";
import { useOverviewNewest } from "./overview-reads";
import { OVERVIEW_ACTIVITY_ROWS, OVERVIEW_DAYS } from "./overview-requests";
import { OverviewRequestsSkeleton } from "./overview-requests-skeleton";
import { RequestsBox } from "./requests-box";
import { StartSessionCard } from "./start-session-card";
import { TotalsStrip } from "./totals-strip";
import {
  VAULT_HEADER_ACTIONS_CLASS,
  VAULT_HEADER_CLASS,
  VAULT_HEADER_TITLE_CLASS,
} from "./vault-header-classes";
import { VaultNumberTile } from "./vault-number-tile";
import { OVERVIEW_NUMBERS } from "./vault-overview-words";

export const VaultOverview = ({
  orgId,
  vault,
}: {
  orgId: string;
  vault: Vault;
}) => {
  const router = useRouter();
  const { id: vaultId, name, logoUrl, color } = vault;
  // The head's tile and its menu change the same image.
  const image = useVaultImage(vaultId);
  const services = useVaultServiceCount(vaultId);
  const sessions = useLiveSessionCount(vaultId);
  const today = useRequestsToday(vaultId, OVERVIEW_DAYS);
  const newest = useOverviewNewest(vaultId);

  // The page owns the dialog: the card that opens it goes the moment the
  // session is active, while the dialog still shows its token.
  const [sessionOpen, setSessionOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Rename and Delete open from the menu. When they close, the keyboard
  // goes back to its button.
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = (event: Event) => giveFocusBack(event, opener.current);
  const rows = newest.data?.data.slice(0, OVERVIEW_ACTIVITY_ROWS);

  return (
    <div className="flex flex-col gap-6">
      <div className={VAULT_HEADER_CLASS}>
        <div className={VAULT_HEADER_TITLE_CLASS}>
          {vault.canManage ? (
            <EditableVaultTile
              name={name}
              logoUrl={logoUrl}
              color={color}
              image={image}
            />
          ) : (
            <VaultTile name={name} logoUrl={logoUrl} color={color} />
          )}
          {/* On the baseline: a long name wraps, and the "?" stays on its
              first line. */}
          <div className="flex min-w-0 items-baseline gap-2.5">
            <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
              {name}
            </h1>
            <PageAbout id="vault" opensByItself={false} />
          </div>
        </div>
        <div className={VAULT_HEADER_ACTIONS_CLASS}>
          <VaultRowMenu
            name={name}
            // The menu offers only what the API allows: someone who uses
            // the vault without managing it gets no menu here.
            {...(vault.canManage && {
              onChangeImage: image.choose,
              ...(logoUrl && { onRemoveImage: image.remove }),
              onRename: (from: HTMLElement | null) => {
                opener.current = from;
                setRenameOpen(true);
              },
              onDelete: (from: HTMLElement | null) => {
                opener.current = from;
                setDeleteOpen(true);
              },
            })}
          />
          {/* Who the vault is shared with is read by who manages it. */}
          {vault.canManage ? (
            <VaultShare vaultId={vaultId} vaultName={name} />
          ) : null}
        </div>
      </div>

      {/* One column, 20px apart: starting a session leads while none is
          active, the numbers sum the vault up, then what needs the person,
          the last 14 days of requests and the newest of them. The address
          for a chat app is last, so it pushes none of them down. */}
      <div className="flex min-w-0 flex-col gap-5">
        {sessions.value === 0 ? (
          <StartSessionCard
            action={
              <Button onClick={() => setSessionOpen(true)}>
                <Plus aria-hidden="true" />
                New agent session
              </Button>
            }
          />
        ) : null}
        <TotalsStrip>
          <VaultNumberTile label={OVERVIEW_NUMBERS[0]} number={services} />
          <VaultNumberTile label={OVERVIEW_NUMBERS[1]} number={sessions} />
          <VaultNumberTile label={OVERVIEW_NUMBERS[2]} number={today} />
        </TotalsStrip>
        <WaitingBox
          vault={vaultId}
          session={null}
          skeleton={<OverviewRequestsSkeleton />}
        >
          <RequestsBox orgId={orgId} vaultId={vaultId} />
          <section
            aria-labelledby="vault-newest-activity"
            className="flex flex-col gap-3"
          >
            <div className="flex items-baseline justify-between gap-4">
              <h2 id="vault-newest-activity" className="text-base font-medium">
                Newest activity
              </h2>
              <Link
                href={vaultActivityHref(orgId, vaultId)}
                className={cn(TEXT_LINK_CLASS, "touch-reach")}
              >
                All activity
              </Link>
            </div>
            {failedToShow(newest) ? (
              <ScreenError
                title="Could not load the newest activity"
                requestId={requestIdOf(newest.error)}
                onRetry={() => void newest.refetch()}
                retrying={newest.isFetching}
              />
            ) : rows?.length === 0 ? (
              <p className="bg-card text-muted-foreground rounded-lg border px-4 py-8 text-center text-sm">
                No requests yet. When an agent uses this vault, its requests
                show here.
              </p>
            ) : (
              <ActivityTable
                orgId={orgId}
                rows={rows}
                list={vaultId}
                loadingRows={OVERVIEW_ACTIVITY_ROWS}
              />
            )}
          </section>
          <McpAddressCard mcpUrl={vault.mcpUrl} />
        </WaitingBox>
      </div>

      <NewSessionDialog
        orgId={orgId}
        vault={vault}
        open={sessionOpen}
        onOpenChange={setSessionOpen}
      />
      <RenameVaultDialog
        vault={vault}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={returnFocus}
      />
      <DeleteVaultDialog
        vault={vault}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={returnFocus}
        // The page is about a vault that is gone: back to the list.
        onDeleted={() => router.replace(vaultsPath(orgId))}
      />
    </div>
  );
};

"use client";

import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { PageHeader } from "@dashboard/page-header";
import {
  VaultGroups,
  VaultUsers,
  vaultGroupsPresent,
} from "@private/vault-share";
import type { Vault } from "@/lib/api/v2-vaults";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import { TabsActionRow } from "@/lib/components/tabs-action";
import { accessPath } from "@/lib/navigation";
import {
  ACCESS_TAB_WORDS,
  ACCESS_TITLE,
} from "@/lib/screens/access/access-words";
import { pushUrl } from "@/lib/shallow-url";
import {
  isShownAccessTab,
  SHOWN_ACCESS_TABS,
  useAccessPlace,
} from "./access-tabs";
import { VaultMachines } from "./vault-machines";

export interface VaultAccessProps {
  orgId: string;
  vault: Pick<Vault, "id" | "canManage">;
}

/**
 * The Access page of a vault that has answered: who can use it, on three
 * tabs. Users (the people, and every way each of them can), Machines (the
 * machine identities made for it) and Groups (where the build has them).
 * The open tab's own button (Add people, New machine, Add groups) is at
 * the end of the tabs' line. The open tab is in the URL (`?tab=`), and
 * moving between tabs asks the server for nothing.
 */
export const VaultAccess = ({ orgId, vault }: VaultAccessProps) => {
  const { tab, cursor } = useAccessPlace();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={ACCESS_TITLE} about="access" />
      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (isShownAccessTab(next))
            pushUrl(accessPath(orgId, vault.id, next));
        }}
        className="gap-4"
      >
        <TabsActionRow
          tabs={
            <SlidingTabsList active={tab} aria-label="Access">
              {SHOWN_ACCESS_TABS.map((value) => (
                <TabsTrigger key={value} value={value}>
                  {ACCESS_TAB_WORDS[value]}
                </TabsTrigger>
              ))}
            </SlidingTabsList>
          }
        >
          <TabsContent value="users" className="panel-enter">
            <VaultUsers vaultId={vault.id} canManage={vault.canManage} />
          </TabsContent>
          <TabsContent value="machines" className="panel-enter">
            <VaultMachines orgId={orgId} vault={vault} cursor={cursor} />
          </TabsContent>
          {vaultGroupsPresent ? (
            <TabsContent value="groups" className="panel-enter">
              <VaultGroups vaultId={vault.id} canManage={vault.canManage} />
            </TabsContent>
          ) : null}
        </TabsActionRow>
      </Tabs>
    </div>
  );
};

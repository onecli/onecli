"use client";

// `@private/vault-share` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A vault here is used by one person: there is
// nobody to share it with, so no Share button is drawn, the Users tab shows
// that person as the organization's owner, and there are no groups.
import { useMe } from "@/hooks/use-me";
import { AccessPeopleSkeleton } from "@/lib/screens/access/access-people-skeleton";
import { AccessPersonRow } from "@/lib/screens/access/access-person-row";
import { ORG_ROLE_WAY } from "@/lib/screens/access/access-words";

export interface VaultShareProps {
  vaultId: string;
  vaultName: string;
}

export const VaultShare = (props: VaultShareProps): null => {
  void props;
  return null;
};

/** No Share, so nothing while the page loads either. */
export const VaultShareSkeleton = (): null => null;

/** No Add people either. */
export const VaultUsersActionSkeleton = (): null => null;

export interface VaultUsersProps {
  vaultId: string;
  canManage: boolean;
}

/** The one person who can use the vault: the signed-in person. */
export const VaultUsers = (props: VaultUsersProps) => {
  void props;
  const me = useMe();
  if (!me.data)
    return (
      <div aria-busy="true">
        <span className="sr-only">Loading people</span>
        <AccessPeopleSkeleton />
      </div>
    );
  const { name, email } = me.data.user;
  return (
    <ul aria-label="People" className="bg-card divide-y rounded-lg border">
      <AccessPersonRow name={name} email={email} ways={[ORG_ROLE_WAY.owner]} />
    </ul>
  );
};

export interface VaultGroupsProps {
  vaultId: string;
  canManage: boolean;
}

export const VaultGroups = (props: VaultGroupsProps): null => {
  void props;
  return null;
};

/** No groups in this build: the Access page has no Groups tab. */
export const vaultGroupsPresent = false;

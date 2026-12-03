// `@private/vault-people` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A vault here is used by one person, so the tab
// says so.
import { AvailableOnCloudCard } from "@/lib/components/available-on-cloud-card";

export interface VaultPeopleProps {
  vaultId: string;
  /** The person's own personal vault. Every vault here has one person, so
   *  the tab reads the same either way. */
  personal?: boolean;
}

export const VaultPeople = ({ vaultId }: VaultPeopleProps) => {
  void vaultId;
  return (
    <div className="flex flex-col gap-4">
      <div className="bg-card rounded-lg border p-4">
        <p className="text-sm font-medium">Only you</p>
        <p className="text-muted-foreground text-sm">
          You are the only person who can use this vault.
        </p>
      </div>
      <AvailableOnCloudCard>
        Share a vault with the people you work with.
      </AvailableOnCloudCard>
    </div>
  );
};

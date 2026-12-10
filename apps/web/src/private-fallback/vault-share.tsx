// `@private/vault-share` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A vault here is used by one person: there is
// nobody to share it with, so no Share button is drawn.
export interface VaultShareProps {
  vaultId: string;
  vaultName: string;
}

export const VaultShare = (props: VaultShareProps): null => {
  void props;
  return null;
};

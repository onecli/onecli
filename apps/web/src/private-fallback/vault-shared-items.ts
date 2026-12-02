// `@private/vault-shared-items` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). This build has no shared items,
// so a vault has nothing shared with it and the section is not drawn.

export interface VaultSharedItemsProps {
  vault: { id: string; name: string };
}

export const VaultSharedItems = (props: VaultSharedItemsProps) => {
  void props;
  return null;
};

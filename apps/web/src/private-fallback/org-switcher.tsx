// `@private/org-switcher` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). A self-hosted dashboard has one
// organization per person: nothing to switch, so the top bar holds the
// vault switcher alone.
export interface OrgSwitcherSlotProps {
  orgId: string;
}

export const OrgSwitcherSlot = (props: OrgSwitcherSlotProps): null => {
  void props;
  return null;
};

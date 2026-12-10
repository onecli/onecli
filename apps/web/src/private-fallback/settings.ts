// `@private/settings` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). The team and shared services screens' stand-ins.
// Plain calls, not JSX, so this file keeps its `.ts` name.
import { createElement } from "react";
import { AvailableOnCloudCard } from "@/lib/components/available-on-cloud-card";

/** The hosted product's card in place of the team screens. */
export const MembersScreen = (props: { orgId: string }) => {
  void props;
  return createElement(
    AvailableOnCloudCard,
    null,
    "Invite people and manage their access to your organization.",
  );
};

export const GroupsScreen = (props: { orgId: string }) => {
  void props;
  return createElement(
    AvailableOnCloudCard,
    null,
    "Share vaults with a team and set roles from your sign-in provider.",
  );
};

export const SignInScreen = (props: { orgId: string }) => {
  void props;
  return createElement(
    AvailableOnCloudCard,
    null,
    "People sign in with their company account, and join or leave as your directory says.",
  );
};

const SHARED_SERVICES =
  "Add a key or an app once, and share it with the vaults you pick.";

export const SharedServicesScreen = (props: { orgId: string }) => {
  void props;
  return createElement(AvailableOnCloudCard, null, SHARED_SERVICES);
};

export const SharedServiceScreen = (props: {
  orgId: string;
  serviceId: string;
}) => {
  void props;
  return createElement(AvailableOnCloudCard, null, SHARED_SERVICES);
};

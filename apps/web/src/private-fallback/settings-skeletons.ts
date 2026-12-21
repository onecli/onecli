// `@private/settings-skeletons` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). The tabs are the hosted
// product's card here, which needs no read: their loading picture is the
// same card. Plain calls, not JSX, so this file keeps its `.ts` name.
import { GroupsScreen, SharedServicesScreen, SignInScreen } from "./settings";

export const GroupsScreenSkeleton = () => GroupsScreen({ orgId: "" });
export const SignInScreenSkeleton = () => SignInScreen({ orgId: "" });
export const SharedServicesScreenSkeleton = () =>
  SharedServicesScreen({ orgId: "" });

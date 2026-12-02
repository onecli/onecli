// `@private/request-app` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). The slot renders nothing (the shared dispatcher
// shows the link to the issue form instead).
export const RequestAppSlot = <P extends object>(props: P): null => {
  void props;
  return null;
};

/** Requests are collected in the app (a dialog), not on an issue form. */
export const inAppRequests = (): boolean => false;

"use client";

import {
  ConnectSourceForm,
  type ConnectFormProps,
} from "./connect-source-form";

/** Connects 1Password with a service account token. */
export const ConnectOnePasswordForm = (props: ConnectFormProps) => (
  <ConnectSourceForm
    {...props}
    provider="onepassword"
    inputOf={(serviceAccountToken) => ({
      provider: "onepassword",
      serviceAccountToken,
    })}
  />
);

"use client";

import {
  ConnectSourceForm,
  type ConnectFormProps,
} from "./connect-source-form";

/** Connects Bitwarden Secrets Manager with a machine account's access token. */
export const ConnectBitwardenForm = (props: ConnectFormProps) => (
  <ConnectSourceForm
    {...props}
    provider="bitwarden"
    inputOf={(accessToken) => ({ provider: "bitwarden", accessToken })}
  />
);

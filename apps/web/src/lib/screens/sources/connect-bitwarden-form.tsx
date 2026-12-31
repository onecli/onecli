"use client";

import {
  ConnectSourceForm,
  type ConnectFormProps,
} from "./connect-source-form";

/** Connects Bitwarden with the pairing code `aac listen --psk` prints. */
export const ConnectBitwardenForm = (props: ConnectFormProps) => (
  <ConnectSourceForm
    {...props}
    provider="bitwarden"
    inputOf={(pairingCode) => ({ provider: "bitwarden", pairingCode })}
  />
);

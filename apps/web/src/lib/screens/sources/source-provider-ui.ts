import type { ComponentType } from "react";
import { BitwardenPickerDialog } from "./bitwarden-picker-dialog";
import { ConnectBitwardenForm } from "./connect-bitwarden-form";
import { ConnectKeeperSecurityForm } from "./connect-keepersecurity-form";
import { ConnectOnePasswordForm } from "./connect-onepassword-form";
import type { ConnectFormProps } from "./connect-source-form";
import { KeeperSecurityPickerDialog } from "./keepersecurity-picker-dialog";
import { OnePasswordPickerDialog } from "./onepassword-picker-dialog";
import type { SourcePickerProps } from "./source-picker-props";
import type { SourceProviderId } from "./source-providers";

/** Each provider's connect form and picker: one row per provider, beside
 *  its words in `source-providers.ts`. */
export const SOURCE_PROVIDER_UI: Record<
  SourceProviderId,
  {
    ConnectForm: ComponentType<ConnectFormProps>;
    Picker: ComponentType<SourcePickerProps>;
  }
> = {
  onepassword: {
    ConnectForm: ConnectOnePasswordForm,
    Picker: OnePasswordPickerDialog,
  },
  bitwarden: {
    ConnectForm: ConnectBitwardenForm,
    Picker: BitwardenPickerDialog,
  },
  keepersecurity: {
    ConnectForm: ConnectKeeperSecurityForm,
    Picker: KeeperSecurityPickerDialog,
  },
};

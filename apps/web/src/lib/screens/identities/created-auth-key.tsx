"use client";

import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { API_ORIGIN } from "@/lib/api-fetch";
import { CopyField } from "@/lib/components/copy-field";
import { authKeyLines } from "./identity-words";

export interface CreatedAuthKeyProps {
  /** The auth key itself. It is drawn here and kept nowhere by this
   *  component: closing the dialog drops it. */
  token: string;
  onDone: () => void;
}

/**
 * "Copy the auth key now": the one time an auth key is on screen, then the
 * two lines that use it where the job runs. Each Copy writes only its own
 * field. Nothing here is a link, and nothing is asked of any server.
 */
export const CreatedAuthKey = ({ token, onDone }: CreatedAuthKeyProps) => {
  // The API the dashboard itself calls: the deployment's, whatever host
  // this page is on.
  const lines = authKeyLines(token, API_ORIGIN);
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-2">
        <CopyField
          value={token}
          label="The auth key"
          hint={(copied) =>
            copied
              ? "Copied. Store it as a secret: it cannot be shown again."
              : "Store it as a secret, in your CI or on the server. It cannot be shown again."
          }
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="text-sm">
          Where the job runs, set the key and the API it belongs to:
        </p>
        <CopyField
          value={lines.variables}
          label="The variables to set"
          copyLabel="Copy the variables"
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="text-sm">Then start an agent session with it:</p>
        <CopyField
          value={lines.command}
          label="The command to run"
          copyLabel="Copy the command"
        />
      </div>
      <DialogFooter>
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
};

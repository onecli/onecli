"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import { CopyField } from "@/lib/components/copy-field";
import { buildLoginCommand, CLI_INSTALL_COMMAND } from "./cli-commands";
import { useBrowserApiOrigin } from "./use-browser-api-origin";

/**
 * The two lines a person runs in their terminal: install the CLI, then
 * sign it in. The sign-in line names a self-host's API, which only the
 * browser knows (`useBrowserApiOrigin`), so until hydration it is a
 * placeholder as tall as the field.
 */
export const CliSetupStep = () => {
  const origin = useBrowserApiOrigin();
  const login = origin === null ? null : buildLoginCommand(origin);
  return (
    <ol className="flex flex-col gap-3 text-left">
      <li className="flex flex-col gap-1.5">
        <p className="font-medium">Install the CLI</p>
        <CopyField
          value={CLI_INSTALL_COMMAND}
          label="Install the CLI"
          copyLabel="Copy the install command"
        />
      </li>
      <li className="flex flex-col gap-1.5">
        <p className="font-medium">Sign in</p>
        {origin === null ? (
          <Skeleton aria-hidden="true" className="h-9 w-full" />
        ) : login ? (
          <CopyField
            value={login}
            label="Sign in"
            copyLabel="Copy the sign-in command"
          />
        ) : (
          <p role="alert">Could not show the command. Check the API address.</p>
        )}
      </li>
    </ol>
  );
};

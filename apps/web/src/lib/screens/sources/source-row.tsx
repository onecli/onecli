"use client";

import { useState } from "react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { useSourceStatus } from "@/hooks/use-sources";
import type { SourceProvider } from "@/lib/api/gateway-sources";
import type { VaultSource } from "@/lib/api/v2-sources";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import { ConnectSourceForm } from "./connect-source-form";
import { DisconnectSourceDialog } from "./disconnect-source-dialog";
import {
  SOURCE_ICONS,
  SOURCE_NAMES,
  STANDING_WORDS,
  sourceUse,
  standingOf,
  statusLine,
  statusNotes,
} from "./source-words";

export interface SourceRowProps {
  vault: { id: string; name: string };
  provider: SourceProvider;
  /** The vault's pairing with this password manager, or null for none. */
  source: VaultSource | null;
}

/**
 * One password manager on one vault: its name, whether it is connected and
 * since when, and the one thing to do next. Whether it is paired is the
 * API's list. Whether it can be reached is the gateway's answer, asked
 * only for a paired one.
 */
export const SourceRow = ({ vault, provider, source }: SourceRowProps) => {
  const paired = source !== null;
  const status = useSourceStatus(vault.id, provider, { enabled: paired });
  const [connecting, setConnecting] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const name = SOURCE_NAMES[provider];
  const standing = standingOf(paired, status.data);
  const unchecked = paired && status.isError;
  const notes = paired ? statusNotes(provider, status.data) : [];

  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex items-center gap-3">
        <AppIcon icon={SOURCE_ICONS[provider]} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{name}</span>
          <span className="text-muted-foreground block truncate text-xs">
            {statusLine(source ? source.createdAt : null)}
          </span>
          {source ? (
            <span className="text-muted-foreground block text-xs break-words">
              {sourceUse(source.sessionsCanList)}
            </span>
          ) : null}
          {notes.map((note) => (
            <span
              key={note}
              className="block text-xs break-words text-amber-700 dark:text-amber-300"
            >
              {note}
            </span>
          ))}
        </span>
        {standing === "not_connected" ? (
          connecting ? null : (
            <Button
              variant="outline"
              size="sm"
              aria-label={`Connect ${name}`}
              onClick={() => setConnecting(true)}
            >
              Connect
            </Button>
          )
        ) : (
          <Badge
            variant={
              standing === "connected"
                ? "allow"
                : standing === "not_reachable"
                  ? "never"
                  : "outline"
            }
          >
            {STANDING_WORDS[standing]}
          </Badge>
        )}
      </div>

      {!paired && connecting ? (
        <ConnectSourceForm
          vaultId={vault.id}
          provider={provider}
          onConnected={() => setConnecting(false)}
          onCancel={() => setConnecting(false)}
        />
      ) : null}

      {paired ? (
        <div className="flex flex-wrap items-center gap-2">
          {unchecked ? (
            <span className="text-muted-foreground text-xs">
              Could not check whether it can be reached.
            </span>
          ) : null}
          {standing === "not_reachable" || unchecked ? (
            <Button
              variant="outline"
              size="sm"
              disabled={status.isFetching}
              aria-label={`Check ${name} again`}
              onClick={() => void status.refetch()}
            >
              {status.isFetching ? "Checking…" : "Check again"}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            aria-label={`Disconnect ${name}`}
            onClick={() => setDisconnectOpen(true)}
          >
            Disconnect
          </Button>
        </div>
      ) : null}

      <DisconnectSourceDialog
        vault={vault}
        provider={provider}
        sessionsCanList={source?.sessionsCanList}
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
      />
    </li>
  );
};

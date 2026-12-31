"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { useSource } from "@/hooks/use-sources";
import type { VaultSource } from "@/lib/api/v2-sources";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { vaultPath } from "@/lib/navigation";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import { ConnectSourceDialog } from "./connect-source-dialog";
import { DisconnectSourceDialog } from "./disconnect-source-dialog";
import { HelpText } from "./help-text";
import {
  SOURCE_PROVIDER_INFO,
  type SourceProviderId,
} from "./source-providers";
import {
  STANDING_WORDS,
  connectedLine,
  keyCount,
  problemHint,
  standingOf,
  type SourceStanding,
} from "./source-words";

export interface SourceRowProps {
  orgId: string;
  vaultId: string;
  provider: SourceProviderId;
  /** The vault's connection to this secret manager, or null for none. */
  source: VaultSource | null;
  /** The person manages the vault: connect, reconnect and disconnect. */
  canManage: boolean;
}

const BADGE: Record<SourceStanding, "outline" | "allow" | "never"> = {
  checking: "outline",
  unchecked: "outline",
  connected: "allow",
  unavailable: "never",
  listener_offline: "never",
  rejected: "never",
};

/**
 * One secret manager on a vault's Secret managers page: whether it works
 * now, since when it is connected, the keys that read from it (a link to
 * them on Services), and what to do next. Whether it works is asked only
 * of a connected one.
 */
export const SourceRow = ({
  orgId,
  vaultId,
  provider,
  source,
  canManage,
}: SourceRowProps) => {
  const live = useSource(vaultId, source?.id ?? "", {
    enabled: source !== null,
  });
  // Connect and Reconnect are one button: where the keyboard goes once a
  // disconnect takes its own button (and its open dialog) away.
  const connectButton = useRef<HTMLButtonElement>(null);
  const sourceId = source?.id ?? null;
  const shownId = useRef(sourceId);
  useEffect(() => {
    const was = shownId.current;
    shownId.current = sourceId;
    // Only when the keyboard was lost with them: a disconnect seen on a
    // later read, while the person is elsewhere, moves nothing.
    const lost =
      document.activeElement === null ||
      document.activeElement === document.body;
    if (was !== null && sourceId === null && lost) {
      connectButton.current?.focus();
    }
  }, [sourceId]);
  const { name, icon } = SOURCE_PROVIDER_INFO[provider];
  const standing = standingOf(live.data?.live, live.isError);
  const hint = source ? problemHint(provider, standing, canManage) : null;
  const checkAgain =
    source !== null && standing !== "connected" && standing !== "checking";

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
      <AppIcon icon={icon} />
      {/* A floor for the words: on a phone the buttons go to a line of
          their own instead of squeezing the name away. */}
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex items-center gap-2">
          <h2 className="truncate text-sm font-medium">{name}</h2>
          {source ? (
            // A check again says its answer to a screen reader too.
            <span aria-live="polite">
              <Badge variant={BADGE[standing]}>
                {STANDING_WORDS[standing]}
              </Badge>
            </span>
          ) : null}
        </div>
        <p className="text-muted-foreground text-xs">
          {source ? (
            <>
              {connectedLine(source.createdAt)} ·{" "}
              {source.usedBy > 0 ? (
                <Link
                  href={vaultPath(orgId, vaultId, "services", {
                    source: provider,
                  })}
                  className={TEXT_LINK_CLASS}
                >
                  {keyCount(source.usedBy)}
                </Link>
              ) : (
                keyCount(0)
              )}
            </>
          ) : (
            "Not connected"
          )}
        </p>
        {hint ? (
          <p className="text-muted-foreground text-xs">
            <HelpText parts={hint} />
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {checkAgain ? (
          <Button
            variant="outline"
            size="sm"
            loading={live.isFetching}
            aria-label={`Check again: ${name}`}
            onClick={() => void live.refetch()}
          >
            {live.isFetching ? "Checking…" : "Check again"}
          </Button>
        ) : null}
        {canManage ? (
          <ConnectSourceDialog
            vaultId={vaultId}
            provider={provider}
            reconnect={source !== null}
          >
            <Button
              ref={connectButton}
              variant={source ? "outline" : "default"}
              size="sm"
              aria-label={`${source ? "Reconnect" : "Connect"} ${name}`}
            >
              {source ? "Reconnect" : "Connect"}
            </Button>
          </ConnectSourceDialog>
        ) : null}
        {canManage && source ? (
          <DisconnectSourceDialog
            vaultId={vaultId}
            provider={provider}
            source={source}
          >
            <Button
              variant="outline"
              size="sm"
              aria-label={`Disconnect ${name}`}
            >
              Disconnect
            </Button>
          </DisconnectSourceDialog>
        ) : null}
      </div>
    </li>
  );
};

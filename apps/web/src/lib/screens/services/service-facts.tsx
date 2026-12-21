import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import type { ServiceDetails } from "@/lib/api/v2-services";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import type { VaultColor } from "@onecli/api/lib/vault-colors";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { dayOf, lastUsedWords } from "@/lib/screens/services/service-words";
import { SourceValue } from "./source-value";

export interface ServiceFactsProps {
  service: Pick<
    ServiceDetails,
    | "kind"
    | "app"
    | "hosts"
    | "createdAt"
    | "rotatedAt"
    | "lastUsedAt"
    | "sentAs"
    | "addedBy"
    | "source"
  >;
  /** The app's or provider's name, when it is known. The service itself
   *  carries only an id. */
  appName?: string | null;
  /** The service is its row in a list, until its own read lands: the
   *  lines only that read has (how a key is sent) are held as
   *  placeholders, so nothing under them moves when it comes. */
  pending?: boolean;
  /** The service's vault. Null while its name is not known. */
  vaultName: string | null;
  /** The vault's image, drawn in its tile. */
  vaultLogoUrl?: string | null;
  /** The vault's colour. Null while it is not known. */
  vaultColor?: VaultColor | null;
  vaultHref: string;
  /** Opens Replace for a key. Absent: no Replace button. */
  onReplace?: () => void;
  /** The Replace button, for focus to come back to. */
  replaceRef?: React.Ref<HTMLButtonElement>;
}

/** Dots in place of a value. The API never sends one: these say so. */
const DOTS = "••••••••••••";

/**
 * What a service is: its value (never shown, or the secret manager it
 * is read from), where it works, how it is
 * sent, which vault holds it and who added it. A row the API has nothing
 * for is left out, never shown empty. The list fills the panel's width,
 * as the header above it does.
 */
export const ServiceFacts = ({
  service,
  appName,
  pending = false,
  vaultName,
  vaultLogoUrl = null,
  vaultColor = null,
  vaultHref,
  onReplace,
  replaceRef,
}: ServiceFactsProps) => (
  <dl className="divide-border-soft border-border-soft w-full divide-y border-y text-sm">
    {service.kind === "app" ? null : (
      <Fact term="Value" className="flex items-center justify-between gap-3">
        {/* The words wrap among themselves when the row is narrow, and
            Replace stays beside them, at the right edge. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {service.source ? (
            <SourceValue source={service.source} />
          ) : (
            <>
              {/* Drawn like the hidden part of Sent as, below. */}
              <span aria-hidden="true" className="font-mono text-[13px]">
                {DOTS}
              </span>
              <span>Never sent to agents</span>
            </>
          )}
          <span className="text-muted-foreground">
            Set{" "}
            <time dateTime={service.rotatedAt}>{dayOf(service.rotatedAt)}</time>
          </span>
        </span>
        {onReplace ? (
          <Button
            ref={replaceRef}
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={onReplace}
          >
            Replace
          </Button>
        ) : null}
      </Fact>
    )}
    {service.app ? (
      <Fact
        term={service.kind === "app" ? "App" : "Provider"}
        className="break-words"
      >
        {appName ?? service.app}
      </Fact>
    ) : null}
    <Fact term="Works on">
      {service.hosts.length === 0 ? (
        "No host"
      ) : (
        <ul className="grid gap-0.5">
          {service.hosts.map((host) => (
            <li key={host} className="font-mono text-[13px] break-all">
              {host}
            </li>
          ))}
        </ul>
      )}
    </Fact>
    {service.sentAs ? (
      <Fact term="Sent as" className="font-mono text-[13px] break-all">
        {service.sentAs}
      </Fact>
    ) : pending && service.kind !== "app" ? (
      // Every key but a rare one says how it is sent: its line waits here.
      <Fact term="Sent as">
        <span className="flex h-5 items-center">
          <Skeleton className="h-4 w-40" />
        </span>
      </Fact>
    ) : null}
    <Fact term="Vault">
      <Link
        href={vaultHref}
        className={cn(
          TEXT_LINK_CLASS,
          "inline-flex max-w-full items-center gap-2",
        )}
      >
        {vaultName ? (
          <VaultTile
            name={vaultName}
            logoUrl={vaultLogoUrl}
            color={vaultColor}
            size="sm"
          />
        ) : null}
        <span className="truncate">{vaultName ?? "Open the vault"}</span>
      </Link>
    </Fact>
    <Fact term="Added">
      {service.addedBy ? `${service.addedBy.name} on ` : null}
      <time dateTime={service.createdAt}>{dayOf(service.createdAt)}</time>
    </Fact>
    <Fact term="Last used">
      {service.lastUsedAt === null ? (
        lastUsedWords(null)
      ) : (
        <time dateTime={service.lastUsedAt}>
          {lastUsedWords(service.lastUsedAt)}
        </time>
      )}
    </Fact>
  </dl>
);

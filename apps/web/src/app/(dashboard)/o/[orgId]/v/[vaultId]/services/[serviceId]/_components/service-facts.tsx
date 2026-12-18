import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { ServiceDetails } from "@/lib/api/v2-services";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import type { VaultColor } from "@onecli/api/lib/vault-colors";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { dayOf, lastUsedWords } from "@/lib/screens/services/service-words";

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
  >;
  /** The app's or provider's name, when it is known. The service itself
   *  carries only an id. */
  appName?: string | null;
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
const DOTS = "••••••••••••••••••••";

/**
 * What a service is: its value (never shown), where it works, how it is
 * sent, which vault holds it and who added it. A row the API has nothing
 * for is left out, never shown empty.
 */
export const ServiceFacts = ({
  service,
  appName,
  vaultName,
  vaultLogoUrl = null,
  vaultColor = null,
  vaultHref,
  onReplace,
  replaceRef,
}: ServiceFactsProps) => (
  <dl className="divide-border-soft border-border-soft w-full max-w-2xl divide-y border-y text-sm">
    {service.kind === "app" ? null : (
      <Fact
        term="Value"
        className="flex flex-wrap items-center gap-x-3 gap-y-1"
      >
        <span aria-hidden="true" className="font-mono tracking-widest">
          {DOTS}
        </span>
        <span>Never sent to agents</span>
        <span className="text-muted-foreground">
          Set{" "}
          <time dateTime={service.rotatedAt}>{dayOf(service.rotatedAt)}</time>
        </span>
        {onReplace ? (
          <Button
            ref={replaceRef}
            variant="outline"
            size="sm"
            className="sm:ml-auto"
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

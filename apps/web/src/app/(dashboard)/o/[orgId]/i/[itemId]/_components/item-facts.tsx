import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { ItemDetails } from "@/lib/api/v2-items";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { dayOf, lastUsedWords } from "@/lib/screens/items/item-words";

export interface ItemFactsProps {
  item: Pick<
    ItemDetails,
    | "kind"
    | "service"
    | "hosts"
    | "createdAt"
    | "rotatedAt"
    | "lastUsedAt"
    | "sentAs"
    | "addedBy"
  >;
  /** The app's or provider's name, when it is known. The item itself
   *  carries only an id. */
  serviceName?: string | null;
  /** The item's vault. Null while its name is not known. */
  vaultName: string | null;
  /** True for the person's own vault: its tile is the lock. */
  vaultPersonal?: boolean;
  /** The vault's image, drawn in its tile. */
  vaultLogoUrl?: string | null;
  vaultHref: string;
  /** Opens Replace for a key. Absent: no Replace button. */
  onReplace?: () => void;
  /** The Replace button, for focus to come back to. */
  replaceRef?: React.Ref<HTMLButtonElement>;
}

/** Dots in place of a value. The API never sends one: these say so. */
const DOTS = "••••••••••••••••••••";

/**
 * What an item is: its value (never shown), where it works, how it is
 * sent, which vault holds it and who added it. A row the API has nothing
 * for is left out, never shown empty.
 */
export const ItemFacts = ({
  item,
  serviceName,
  vaultName,
  vaultPersonal = false,
  vaultLogoUrl = null,
  vaultHref,
  onReplace,
  replaceRef,
}: ItemFactsProps) => (
  <dl className="divide-border-soft border-border-soft w-full max-w-2xl divide-y border-y text-sm">
    {item.kind === "app" ? null : (
      <Fact
        term="Value"
        className="flex flex-wrap items-center gap-x-3 gap-y-1"
      >
        <span aria-hidden="true" className="font-mono tracking-widest">
          {DOTS}
        </span>
        <span>Never sent to agents</span>
        <span className="text-muted-foreground">
          Set <time dateTime={item.rotatedAt}>{dayOf(item.rotatedAt)}</time>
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
    {item.service ? (
      <Fact
        term={item.kind === "app" ? "App" : "Provider"}
        className="break-words"
      >
        {serviceName ?? item.service}
      </Fact>
    ) : null}
    <Fact term="Works on">
      {item.hosts.length === 0 ? (
        "No host"
      ) : (
        <ul className="grid gap-0.5">
          {item.hosts.map((host) => (
            <li key={host} className="font-mono text-[13px] break-all">
              {host}
            </li>
          ))}
        </ul>
      )}
    </Fact>
    {item.sentAs ? (
      <Fact term="Sent as" className="font-mono text-[13px] break-all">
        {item.sentAs}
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
            personal={vaultPersonal}
            logoUrl={vaultLogoUrl}
            size="sm"
          />
        ) : null}
        <span className="truncate">{vaultName ?? "Open the vault"}</span>
      </Link>
    </Fact>
    <Fact term="Added">
      {item.addedBy ? `${item.addedBy.name} on ` : null}
      <time dateTime={item.createdAt}>{dayOf(item.createdAt)}</time>
    </Fact>
    <Fact term="Last used">
      {item.lastUsedAt === null ? (
        lastUsedWords(null)
      ) : (
        <time dateTime={item.lastUsedAt}>{lastUsedWords(item.lastUsedAt)}</time>
      )}
    </Fact>
  </dl>
);

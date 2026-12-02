import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import type { ItemDetails } from "@/lib/api/v2-items";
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
  vaultHref: string;
  /** Opens Replace for a key. Absent: no Replace button. */
  onReplace?: () => void;
  /** The Replace button, for focus to come back to. */
  replaceRef?: React.Ref<HTMLButtonElement>;
}

const ROW = "grid gap-1 py-3 sm:grid-cols-[8rem_1fr] sm:items-center sm:gap-4";
const TERM = "text-muted-foreground text-sm";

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
  vaultHref,
  onReplace,
  replaceRef,
}: ItemFactsProps) => (
  <dl className="divide-border-soft border-border-soft w-full max-w-2xl divide-y border-y text-sm">
    {item.kind === "app" ? null : (
      <div className={ROW}>
        <dt className={TERM}>Value</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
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
        </dd>
      </div>
    )}
    {item.service ? (
      <div className={ROW}>
        <dt className={TERM}>{item.kind === "app" ? "App" : "Provider"}</dt>
        <dd className="break-words">{serviceName ?? item.service}</dd>
      </div>
    ) : null}
    <div className={ROW}>
      <dt className={TERM}>Works on</dt>
      <dd>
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
      </dd>
    </div>
    {item.sentAs ? (
      <div className={ROW}>
        <dt className={TERM}>Sent as</dt>
        <dd className="font-mono text-[13px] break-all">{item.sentAs}</dd>
      </div>
    ) : null}
    <div className={ROW}>
      <dt className={TERM}>Vault</dt>
      <dd className="min-w-0">
        <Link
          href={vaultHref}
          className="focus-visible:ring-ring inline-flex max-w-full items-center gap-2 rounded-sm outline-none hover:underline focus-visible:ring-2"
        >
          {vaultName ? (
            <VaultTile name={vaultName} personal={vaultPersonal} size="sm" />
          ) : null}
          <span className="truncate">{vaultName ?? "Open the vault"}</span>
        </Link>
      </dd>
    </div>
    <div className={ROW}>
      <dt className={TERM}>Added</dt>
      <dd>
        {item.addedBy ? `${item.addedBy.name} on ` : null}
        <time dateTime={item.createdAt}>{dayOf(item.createdAt)}</time>
      </dd>
    </div>
    <div className={ROW}>
      <dt className={TERM}>Last used</dt>
      <dd>
        {item.lastUsedAt === null ? (
          lastUsedWords(null)
        ) : (
          <time dateTime={item.lastUsedAt}>
            {lastUsedWords(item.lastUsedAt)}
          </time>
        )}
      </dd>
    </div>
  </dl>
);

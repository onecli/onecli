import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import type { ServiceDetails } from "@/lib/api/v2-services";
import { CopyableValue } from "@/lib/components/copyable-value";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import type { VaultColor } from "@onecli/api/lib/vault-colors";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { dayOf, lastUsedWords } from "@/lib/screens/services/service-words";
import { ConfigureAppButton } from "./configure-app-button";
import { SourceValue } from "./source-value";

export interface ServiceFactsProps {
  service: Pick<
    ServiceDetails,
    | "id"
    | "kind"
    | "name"
    | "keyId"
    | "keyAccount"
    | "keyUser"
    | "app"
    | "vaultId"
    | "hosts"
    | "createdAt"
    | "lastUsedAt"
    | "sentAs"
    | "addedBy"
    | "source"
  >;
  /** The app's or provider's name, when it is known. The service itself
   *  carries only an id. */
  appName?: string | null;
  /** The apps list is on its way: the app's name is held, not its id. */
  appPending?: boolean;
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
  /** Opens Replace, for a key. */
  onReplace: () => void;
  /** The Replace button, for focus to come back to. */
  replaceRef?: React.Ref<HTMLButtonElement>;
  /** The app connects with a sign-in: it holds no secret a person gave, so
   *  it has no Secret row and Configure is beside its app. False for an app
   *  given a key or account details in a form. Null while it is not known:
   *  Configure's place is held, so it never moves under a person's click. */
  signsIn?: boolean | null;
}

/** Dots in place of a value. The API never sends one: these say so. */
const DOTS = "••••••••••••";

/** A line's place while the service's own read is on its way: one line of
 *  the text it stands for, so nothing moves when that comes. */
const HELD_LINE = (
  <span className="flex h-lh items-center">
    <Skeleton className="h-4 w-40" />
  </span>
);

/**
 * The apps whose connections record whose key they hold. Their lines are
 * held while the service's own read is on its way, so its name, its secret
 * and Configure do not move down when it lands. A connection saved before
 * this was recorded has none: its lines go.
 */
const RECORDS_KEY_OWNER: ReadonlySet<string> = new Set(["aws"]);

/** A masked key id as a person reads it: `AKIA••••MPLE` for the stored
 *  `AKIA...MPLE`, its hidden middle drawn as the dots of a hidden value. */
const keyIdWords = (keyId: string): string => keyId.replace("...", "••••");

/**
 * What a service is, a row for each thing the API knows of it: a row it has
 * nothing for is left out, never shown empty. The list fills the panel's
 * width, as the header above it does.
 *
 * A key: its value (dots, or the secret manager it is read from), where it
 * works, how it is sent, and its vault.
 *
 * An app: its vault, whose key it holds and that key's masked id where the
 * connection records them (AWS), else the service's own id to copy. The
 * hosts it works on are its app's, the same for everyone, so they are not
 * said. One given its keys in a form has a Secret row with Configure on it.
 * One that signs in has no secret, and Configure is beside its app.
 */
export const ServiceFacts = ({
  service,
  appName,
  appPending = false,
  pending = false,
  vaultName,
  vaultLogoUrl = null,
  vaultColor = null,
  vaultHref,
  onReplace,
  replaceRef,
  signsIn = true,
}: ServiceFactsProps) => {
  const ownerPending =
    pending && service.app !== null && RECORDS_KEY_OWNER.has(service.app);
  // An app's own button: Configure beside its secret, or Reconnect beside
  // its app when it signs in and has none to show.
  const configure =
    service.kind !== "app" ? null : signsIn === null ? (
      <Skeleton className="h-7 w-20 shrink-0" />
    ) : (
      <ConfigureAppButton
        service={service}
        appName={appName ?? null}
        signsIn={signsIn}
      />
    );
  // Which vault holds it: after how a key is sent, and above an app's id.
  const vault = (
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
  );
  return (
    <dl className="divide-border-soft border-border-soft w-full divide-y border-y text-sm">
      {service.kind === "app" ? null : (
        <Fact term="Value" className="flex items-center justify-between gap-3">
          {/* The dots alone, or where the value is read from. Replace stays
            beside them, at the right edge. */}
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {service.source ? (
              <SourceValue source={service.source} />
            ) : (
              <>
                {/* Drawn like the hidden part of Sent as, below. A screen
                    reader is told it is hidden. */}
                <span aria-hidden="true" className="font-mono text-[13px]">
                  {DOTS}
                </span>
                <span className="sr-only">Hidden</span>
              </>
            )}
          </span>
          <Button
            ref={replaceRef}
            variant="outline"
            size="sm"
            className="touch-reach shrink-0"
            onClick={onReplace}
          >
            Replace
          </Button>
        </Fact>
      )}
      {service.app ? (
        <Fact
          term={service.kind === "app" ? "App" : "Provider"}
          className="flex items-center justify-between gap-3"
        >
          <span className="min-w-0 break-words">
            {appName ?? (appPending ? HELD_LINE : service.app)}
          </span>
          {signsIn === false ? null : configure}
        </Fact>
      ) : null}
      {service.kind === "app" ? (
        <>
          {vault}
          {service.keyAccount || ownerPending ? (
            <Fact term="Account" className="font-mono text-[13px] break-all">
              {service.keyAccount ?? HELD_LINE}
            </Fact>
          ) : null}
          {service.keyUser || ownerPending ? (
            <Fact term="User" className="break-words">
              {service.keyUser ?? HELD_LINE}
            </Fact>
          ) : null}
          <Fact term="Name" className="break-words">
            {service.name}
          </Fact>
          {service.keyId ? (
            // Masked as it is stored: it tells two keys apart, and is not
            // one to copy.
            <Fact term="Key ID" className="font-mono text-[13px] break-all">
              {keyIdWords(service.keyId)}
            </Fact>
          ) : pending ? (
            // Only the service's own read says whether it holds a key with
            // an id: the line waits for it.
            <Fact
              term={ownerPending ? "Key ID" : "ID"}
              className="font-mono text-[13px]"
            >
              {HELD_LINE}
            </Fact>
          ) : (
            <Fact term="ID" className="font-mono text-[13px]">
              <CopyableValue value={service.id} copyLabel="Copy the ID" />
            </Fact>
          )}
          {/* Under the id: what the id names, and the button that sets it
              again. A sign-in has none to show. */}
          {signsIn === false ? (
            <Fact
              term="Secret"
              className="flex items-center justify-between gap-3"
            >
              {/* The dots alone: a screen reader is told it is hidden. */}
              <span className="min-w-0">
                <span aria-hidden="true" className="font-mono text-[13px]">
                  {DOTS}
                </span>
                <span className="sr-only">Hidden</span>
              </span>
              {configure}
            </Fact>
          ) : null}
        </>
      ) : (
        <>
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
          ) : pending ? (
            // Every key but a rare one says how it is sent: its line waits here.
            <Fact term="Sent as" className="font-mono text-[13px]">
              {HELD_LINE}
            </Fact>
          ) : null}
          {vault}
        </>
      )}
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
};

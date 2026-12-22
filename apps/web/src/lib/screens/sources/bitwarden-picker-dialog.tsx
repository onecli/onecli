"use client";

import { useId, useState } from "react";
import { AlertCircle, Globe } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { useSourceEntries } from "@/hooks/use-sources";
import { AppMark } from "@/lib/components/app-mark";
import {
  BITWARDEN_FIELDS,
  BITWARDEN_FIELD_NAMES,
  bitwardenItemId,
  bitwardenRef,
  isBitwardenField,
  type BitwardenField,
} from "./bitwarden-ref";
import type { SourcePickerProps } from "./source-picker-props";
import { SOURCE_PROVIDER_INFO } from "./source-providers";
import { entriesProblem } from "./source-words";

type Way = "find" | "paste";

/**
 * Picks a Bitwarden login for a key. Bitwarden cannot be browsed, so the
 * person finds it by website (the key's host to start with) and approves
 * the request on their machine; only the login's id, username and site come
 * back. Pasting an item id is the way when the site finds nothing. Either
 * way the key stores `bw://<item-id>/<field>`, Password unless picked.
 */
export const BitwardenPickerDialog = ({
  vaultId,
  source,
  host,
  open,
  onOpenChange,
  onPick,
}: SourcePickerProps) => {
  const id = useId();
  const [way, setWay] = useState<Way>("find");
  const [site, setSite] = useState(host);
  const [asked, setAsked] = useState("");
  const [itemId, setItemId] = useState("");
  const [field, setField] = useState<BitwardenField>("password");
  const [tried, setTried] = useState(false);

  const found = useSourceEntries(
    vaultId,
    source.id,
    { parent: null, search: asked },
    { enabled: open && asked !== "" },
  );
  const fields = found.data?.pages.flatMap((page) => page.data) ?? [];
  const match = fields.find((entry) => entry.id === field && entry.ref);
  const pasted = bitwardenItemId(itemId);
  const ready = way === "find" ? match !== undefined : itemId.trim() !== "";

  const close = (next: boolean) => {
    if (!next) {
      setWay("find");
      setAsked("");
      setItemId("");
      setField("password");
      setTried(false);
    }
    onOpenChange(next);
  };

  const use = () => {
    const name = BITWARDEN_FIELD_NAMES[field];
    if (way === "find") {
      if (!match?.ref) return;
      onPick({
        provider: "bitwarden",
        ref: match.ref,
        label: [match.detail ?? asked, name],
      });
    } else {
      setTried(true);
      if (!pasted) return;
      onPick({
        provider: "bitwarden",
        ref: bitwardenRef(pasted, field),
        label: [pasted, name],
      });
    }
  };

  const fieldChoice = (
    <div className="grid gap-2">
      <span id={`${id}-field`} className="text-sm font-medium">
        Field
      </span>
      <ToggleGroup
        type="single"
        variant="segmented"
        value={field}
        aria-labelledby={`${id}-field`}
        onValueChange={(value: string) => {
          if (isBitwardenField(value)) setField(value);
        }}
      >
        {BITWARDEN_FIELDS.map((each) => (
          <ToggleGroupItem key={each} value={each}>
            {BITWARDEN_FIELD_NAMES[each]}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <AppMark icon={SOURCE_PROVIDER_INFO.bitwarden.icon} size={20} />
            <DialogTitle className="text-sm font-semibold">
              Use a Bitwarden login
            </DialogTitle>
          </div>
          <DialogDescription>
            {way === "find"
              ? "Find the login by website. Approve on your computer if Bitwarden asks."
              : "Paste the item id from Bitwarden."}
          </DialogDescription>
        </DialogHeader>

        {way === "find" ? (
          <form
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              // React carries a submit through a portal to the form behind it
              // (the key form a dialog opens over): it ends here.
              event.stopPropagation();
              const next = site.trim().slice(0, 253);
              if (next === asked) void found.refetch();
              else setAsked(next);
            }}
          >
            <Label htmlFor={`${id}-site`}>Website</Label>
            <div className="flex gap-2">
              <Input
                id={`${id}-site`}
                autoFocus
                value={site}
                onChange={(event) => setSite(event.target.value)}
                placeholder="api.example.com"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
              />
              <Button
                type="submit"
                variant="outline"
                disabled={site.trim() === ""}
                loading={asked !== "" && found.isFetching}
              >
                {asked !== "" && found.isFetching ? "Finding…" : "Find"}
              </Button>
            </div>
            {asked === "" || found.isPending ? (
              asked !== "" ? (
                <p role="status" className="text-muted-foreground text-sm">
                  Approve the request in Bitwarden on your computer.
                </p>
              ) : null
            ) : found.isError ? (
              <p role="alert" className="text-destructive flex gap-2 text-sm">
                <AlertCircle aria-hidden="true" className="mt-0.5 size-4" />
                {entriesProblem(source.provider, found.error)}
              </p>
            ) : fields.length === 0 ? (
              <p role="status" className="text-muted-foreground text-sm">
                No single login found for{" "}
                <span className="text-foreground font-mono">{asked}</span>. If
                several logins match,{" "}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto p-0 text-sm"
                  onClick={() => setWay("paste")}
                >
                  paste the item id instead
                </Button>
                .
              </p>
            ) : (
              <p role="status" className="flex items-center gap-2 text-sm">
                <Globe aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 wrap-anywhere">
                  Found: {fields[0]?.detail}
                </span>
              </p>
            )}
          </form>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor={`${id}-item`}>Item id</Label>
            <Input
              id={`${id}-item`}
              autoFocus
              value={itemId}
              onChange={(event) => setItemId(event.target.value)}
              placeholder="2f1c5e1a-8d3b-4c6e-9f0a-1b2c3d4e5f60"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={tried && !pasted ? true : undefined}
              aria-describedby={tried && !pasted ? `${id}-bad` : undefined}
              className="font-mono"
            />
            {tried && !pasted ? (
              <p
                id={`${id}-bad`}
                role="alert"
                className="text-destructive text-sm"
              >
                This is not a Bitwarden item id.
              </p>
            ) : null}
          </div>
        )}

        {fieldChoice}

        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="link"
            className="px-0"
            onClick={() => setWay(way === "find" ? "paste" : "find")}
          >
            {way === "find" ? "Paste an item id instead" : "Find by website"}
          </Button>
          <Button
            type="button"
            // Drawn as an outline until there is something to use: a pale
            // brand fill reads as ready.
            variant={ready ? "brand" : "outline"}
            disabled={!ready}
            onClick={use}
          >
            Use {BITWARDEN_FIELD_NAMES[field].toLowerCase()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

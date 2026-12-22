"use client";

import { useId, useRef, useState } from "react";
import { ExternalLink, TriangleAlert } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { SecretInput } from "@/components/secret-input";
import { useConnectSource } from "@/hooks/use-sources";
import type { SourceConnectInput, VaultSource } from "@/lib/api/v2-sources";
import { HelpText } from "./help-text";
import {
  SOURCE_PROVIDER_INFO,
  type SourceProviderId,
} from "./source-providers";
import { CONNECT_FIELDS, SCOPE_WARNING, connectProblem } from "./source-words";

/** What every provider's connect form takes. */
export interface ConnectFormProps {
  vaultId: string;
  /** The call starts (true) and has its answer (false). Said as it
   *  happens, not on the next render. */
  onPendingChange: (pending: boolean) => void;
  /** The API connected it. */
  onConnected: (source: VaultSource) => void;
  onCancel: () => void;
}

export interface ConnectSourceFormProps<
  P extends SourceProviderId,
> extends ConnectFormProps {
  provider: P;
  /** The body the API takes for what was typed. */
  inputOf: (typed: string) => Extract<SourceConnectInput, { provider: P }>;
}

/**
 * The one field a secret manager is connected with, the scope warning and
 * the dialog's buttons (`ConnectSourceDialog`). Each provider's own form
 * (`connect-onepassword-form`, `connect-bitwarden-form`) says only how its
 * field becomes a body. What is typed is hidden as it is typed, lives in
 * this form alone and is cleared once the API takes it. On a failure it
 * stays, under one fixed sentence that says what to do.
 */
export const ConnectSourceForm = <P extends SourceProviderId>({
  vaultId,
  provider,
  inputOf,
  onPendingChange,
  onConnected,
  onCancel,
}: ConnectSourceFormProps<P>) => {
  const id = useId();
  const [typed, setTyped] = useState("");
  // On the press itself, not on the next render (`isPending` waits for
  // one): a second press, or an Escape, in the same instant finds it.
  const sending = useRef(false);
  const connect = useConnectSource(vaultId);
  const field = CONNECT_FIELDS[provider];
  const { guide } = SOURCE_PROVIDER_INFO[provider];
  const problem = connect.isError
    ? connectProblem(provider, connect.error)
    : null;

  const submit = () => {
    const trimmed = typed.trim();
    if (sending.current || !trimmed) return;
    sending.current = true;
    onPendingChange(true);
    connect
      .mutateAsync(inputOf(trimmed))
      .then((source) => {
        setTyped("");
        connect.reset();
        onConnected(source);
      })
      // The failure is drawn from `connect.error` below.
      .catch(() => undefined)
      .finally(() => {
        sending.current = false;
        onPendingChange(false);
      });
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // React carries a submit through a portal to the form behind it
        // (the key form a dialog opens over): it ends here.
        event.stopPropagation();
        submit();
      }}
    >
      {isKeeper ? (
        <div className="grid gap-2">
          <Label htmlFor={`${id}-method`}>Configuration method</Label>
          <Select
            value={method}
            onValueChange={(next) => {
              // Only the methods listed below can be picked; anything else is ignored.
              if (!isKeeperMethod(next)) return;
              setMethod(next);
              // A token is not a config: what was typed for one is dropped.
              setTyped("");
              pair.reset();
            }}
            disabled={pair.isPending}
          >
            <SelectTrigger id={`${id}-method`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KEEPER_METHODS.map((m) => (
                <SelectItem key={m} value={m}>
                  {KEEPER_METHOD_WORDS[m].option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      <div className="grid gap-2">
        <Label htmlFor={`${id}-field`}>{field.label}</Label>
        <SecretInput
          id={`${id}-field`}
          aria-describedby={problem ? `${id}-help ${id}-problem` : `${id}-help`}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          placeholder={field.placeholder}
        />
        <p id={`${id}-help`} className="text-muted-foreground text-xs">
          <HelpText parts={field.help} />{" "}
          <a
            href={guide}
            target="_blank"
            rel="noopener noreferrer"
            className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-2 hover:no-underline"
          >
            Setup guide
            <ExternalLink aria-hidden="true" className="size-3" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </p>
        {problem ? (
          <p
            id={`${id}-problem`}
            role="alert"
            className="text-destructive text-sm"
          >
            {problem}
          </p>
        ) : null}
      </div>
      <p className="text-muted-foreground flex gap-2 text-xs">
        <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
        <span>{SCOPE_WARNING}</span>
      </p>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={connect.isPending}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          loading={connect.isPending}
          disabled={!typed.trim()}
        >
          {connect.isPending ? "Connecting…" : "Connect"}
        </Button>
      </DialogFooter>
    </form>
  );
};

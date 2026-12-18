"use client";

import { useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { SecretInput } from "@/components/secret-input";
import { usePairSource } from "@/hooks/use-sources";
import {
  KEEPER_METHODS,
  isKeeperMethod,
  type KeeperMethod,
  type PairInput,
  type SourceProvider,
} from "@/lib/api/gateway-sources";
import {
  KEEPER_METHOD_WORDS,
  SOURCE_FIELDS,
  SOURCE_NAMES,
  pairProblem,
} from "./source-words";

export interface ConnectSourceFormProps {
  vaultId: string;
  provider: SourceProvider;
  /** The gateway paired it. */
  onConnected: () => void;
  onCancel: () => void;
}

const inputOf = (
  provider: SourceProvider,
  typed: string,
  method: KeeperMethod,
): PairInput => {
  switch (provider) {
    case "bitwarden":
      return { provider, pairingCode: typed };
    case "keepersecurity":
      return { provider, method, value: typed };
    default:
      return { provider, token: typed };
  }
};

/**
 * The field a password manager is paired with, and its button. What is
 * typed is hidden as it is typed, lives in this form alone and is cleared
 * once the gateway takes it. On a failure it stays, under one fixed
 * sentence that says what to do.
 */
export const ConnectSourceForm = ({
  vaultId,
  provider,
  onConnected,
  onCancel,
}: ConnectSourceFormProps) => {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [method, setMethod] = useState<KeeperMethod>("one_time_token");
  const pair = usePairSource(vaultId);
  const isKeeper = provider === "keepersecurity";
  // Keeper's field follows the method picked; the guide link stays its own.
  const field = isKeeper
    ? { ...SOURCE_FIELDS[provider], ...KEEPER_METHOD_WORDS[method] }
    : SOURCE_FIELDS[provider];
  const name = SOURCE_NAMES[provider];
  const problem = pair.isError ? pairProblem(provider, pair.error) : null;

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second call.
  const connect = () => {
    if (pair.isPending || !typed.trim()) return;
    pair
      .mutateAsync(inputOf(provider, typed, method))
      .then(() => {
        setTyped("");
        pair.reset();
        onConnected();
      })
      // The failure is drawn from `pair.error` below.
      .catch(() => undefined);
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        connect();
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
          {field.help}{" "}
          <a
            href={field.guide}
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
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          loading={pair.isPending}
          disabled={!typed.trim()}
        >
          {pair.isPending ? "Connecting…" : `Connect ${name}`}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pair.isPending}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
};

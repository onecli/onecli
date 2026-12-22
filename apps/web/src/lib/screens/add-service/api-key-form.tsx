"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@onecli/ui/components/radio-group";
import { cn } from "@onecli/ui/lib/utils";
import type { NewKey } from "@/lib/api/v2-services";
import { KeySourceField } from "@/lib/screens/sources/key-source-field";
import { useKeySource } from "@/lib/screens/sources/use-key-source";
import { AddServiceFooter } from "./add-service-footer";
import {
  API_KEY_EXAMPLES,
  EMPTY_API_KEY,
  SENT_AS,
  apiKeyBody,
  apiKeyProblems,
  isSentAs,
  type AddServiceProblem,
  type ApiKeyFields,
  type SentAs,
} from "./add-service-words";
import { CompactKeyValueField } from "./compact-key-value-field";
import { KeyChip } from "./key-chip";
import { TextField } from "./text-field";

export interface ApiKeyFormProps {
  /** The vault the key goes into, to pick its value from a password
   *  manager connected to it. Left out: the value can only be pasted. */
  vaultId?: string;
  pending: boolean;
  problem: AddServiceProblem | null;
  /** Called with the body to send, only when every field passes. */
  onSubmit: (key: NewKey) => void;
  /** A field changed: the last refusal no longer applies. */
  onEdit: () => void;
  onCancel: () => void;
  /** The host the form starts with (a link named it). The examples are
   *  left out: they would replace it. */
  initialHost?: string;
}

type Field = keyof ApiKeyFields;

/** The field each way brings with it, beside the key. */
const OWN: Partial<Record<SentAs, Field>> = {
  header: "header",
  param: "param",
  path: "pathTemplate",
};

/** The fields in reading order, so the first problem is the highest one. */
const READING_ORDER: Field[] = [
  "name",
  "header",
  "param",
  "pathTemplate",
  "value",
  "host",
  "path",
];

/** What a request carries for each way, with the key as a chip. */
const EXAMPLE: Record<SentAs, React.ReactNode> = {
  bearer: (
    <>
      Authorization: Bearer <KeyChip />
    </>
  ),
  header: (
    <>
      X-API-Key: <KeyChip />
    </>
  ),
  param: (
    <>
      ?key=
      <KeyChip />
    </>
  ),
  path: (
    <>
      /bot
      <KeyChip />
      /sendMessage
    </>
  ),
};

const ROW_INPUT =
  "h-[30px] px-2.5 font-mono text-[13px] md:text-[13px] shrink-0";
const ERR = "text-destructive-foreground font-sans text-[13px] basis-full";
/** A labelled block of the form: its label, its field, its problem. */
const BLOCK = "flex min-w-0 flex-col gap-1.5";
/** A word that acts, drawn as a quiet underlined link. */
const LINK_BUTTON =
  "text-muted-foreground decoration-muted-strong hover:text-foreground focus-visible:ring-ring/30 rounded-none text-[13px] underline underline-offset-[3px] outline-none focus-visible:ring-[3px] disabled:opacity-50";

/**
 * An API key: its name, how it is sent, the key, and the host it is for.
 * "Sent as" is a card of four rows, each showing what the request will
 * carry; the picked row holds the real fields in that same place. The key
 * stays in this form until it is sent, and is gone with the form.
 */
export const ApiKeyForm = ({
  vaultId,
  pending,
  problem,
  onSubmit,
  onEdit,
  onCancel,
  initialHost = "",
}: ApiKeyFormProps) => {
  const [fields, setFields] = useState<ApiKeyFields>({
    ...EMPTY_API_KEY,
    host: initialHost,
  });
  // Problems are shown once the person has tried to add, then as they type.
  const [tried, setTried] = useState(false);
  const [source, setSource] = useKeySource(vaultId);
  const [pathOpen, setPathOpen] = useState(false);
  /** The field to put the keyboard in once the form has drawn it. */
  const [focusOn, setFocusOn] = useState<Field | null>(null);
  const problems = tried ? apiKeyProblems(fields, source !== null) : {};
  const ids = {
    sentAs: useId(),
    host: useId(),
    path: useId(),
    err: useId(),
  };
  const inputs = useRef<Partial<Record<Field, HTMLInputElement | null>>>({});
  const ref = (field: Field) => (el: HTMLInputElement | null) => {
    inputs.current[field] = el;
  };
  const errId = (field: Field) => `${ids.err}-${field}`;

  useEffect(() => {
    if (!focusOn) return;
    inputs.current[focusOn]?.focus();
    setFocusOn(null);
  }, [focusOn]);

  const change = (next: Partial<ApiKeyFields>) => {
    setFields((now) => ({ ...now, ...next }));
    onEdit();
  };
  const set = (field: Field) => (value: string) => change({ [field]: value });

  const pick = (way: SentAs) => {
    change({ sentAs: way });
    const own = OWN[way];
    setFocusOn(own && !fields[own].trim() ? own : "value");
  };

  const canLimit = fields.sentAs !== "path";
  const limited = canLimit && pathOpen;

  const described = (field: Field) =>
    problems[field] ? errId(field) : undefined;

  const rowField = (
    field: Field,
    label: string,
    placeholder: string,
    width: number,
    title?: string,
  ) => (
    <Input
      ref={ref(field)}
      title={title}
      value={fields[field]}
      onChange={(event) => set(field)(event.target.value)}
      placeholder={placeholder}
      autoComplete="off"
      spellCheck={false}
      disabled={pending}
      aria-label={label}
      aria-invalid={problems[field] ? true : undefined}
      aria-describedby={described(field)}
      className={ROW_INPUT}
      style={{ width }}
    />
  );

  const keyField = (
    <KeySourceField
      vaultId={vaultId}
      host={fields.host.trim()}
      picked={source}
      onPickedChange={(next) => {
        setSource(next);
        onEdit();
        if (!next) setFocusOn("value");
      }}
      disabled={pending}
      className="flex-[1_1_150px]"
    >
      <CompactKeyValueField
        inputRef={ref("value")}
        value={fields.value}
        onValueChange={set("value")}
        invalid={Boolean(problems.value)}
        describedBy={described("value")}
        disabled={pending}
        className="block"
      />
    </KeySourceField>
  );

  /** The picked row's example, made of the real fields. */
  const own = (way: SentAs) => {
    switch (way) {
      case "bearer":
        return (
          <>
            <span>Authorization: Bearer</span>
            {keyField}
          </>
        );
      case "header":
        return (
          <>
            {rowField("header", "Header name", "X-API-Key", 160)}
            <span>:</span>
            {keyField}
          </>
        );
      case "param":
        return (
          <>
            <span>?</span>
            {rowField("param", "Parameter name", "key", 100)}
            <span>=</span>
            {keyField}
          </>
        );
      case "path":
        return (
          <>
            {rowField(
              "pathTemplate",
              "Path",
              "/bot{value}",
              150,
              "{value} is where the key goes",
            )}
            {keyField}
          </>
        );
    }
  };

  const err = (field: Field) =>
    problems[field] ? (
      <p id={errId(field)} role="alert" className={ERR}>
        {problems[field]}
      </p>
    ) : null;

  return (
    <form
      noValidate
      className="flex flex-1 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        setTried(true);
        const found = apiKeyProblems(fields, source !== null);
        const first = READING_ORDER.find((field) => found[field]);
        if (!first) {
          onSubmit(apiKeyBody(fields, source));
          return;
        }
        if (first === "path") setPathOpen(true);
        setFocusOn(first);
      }}
    >
      {initialHost ? null : (
        <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
          <span>Start from an example</span>
          {API_KEY_EXAMPLES.map((example) => (
            <Button
              key={example.name}
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => {
                change({
                  ...EMPTY_API_KEY,
                  ...example.fields,
                  value: fields.value,
                });
                setTried(false);
                setPathOpen(false);
                setFocusOn("value");
              }}
            >
              {example.name}
            </Button>
          ))}
        </div>
      )}

      <TextField
        ref={ref("name")}
        label="Name"
        value={fields.name}
        onValueChange={set("name")}
        problem={problems.name}
        placeholder="Airtable"
        disabled={pending}
        className="px-2.5"
      />

      <div className={BLOCK}>
        <span id={ids.sentAs} className="text-sm leading-5 font-medium">
          Sent as
        </span>
        <RadioGroup
          aria-labelledby={ids.sentAs}
          value={fields.sentAs}
          disabled={pending}
          onValueChange={(next) => {
            if (isSentAs(next)) pick(next);
          }}
          className="bg-card gap-0 overflow-hidden rounded-none border"
        >
          {SENT_AS.map((way) => {
            const on = fields.sentAs === way.id;
            const radioId = `${ids.sentAs}-${way.id}`;
            return (
              <div
                key={way.id}
                className={cn(
                  // On a phone the four columns do not fit: the way's name
                  // keeps the first line and what it sends goes under it.
                  "border-border-soft grid min-h-[42px] cursor-pointer grid-cols-[16px_124px_minmax(0,1fr)_auto] items-center gap-3 border-t px-3 py-[5px] first:border-t-0 max-sm:grid-cols-[16px_minmax(0,1fr)_auto] max-sm:gap-y-1.5 max-sm:py-2",
                  on && "bg-brand/10",
                  pending && "cursor-default",
                )}
                onClick={(event) => {
                  if (pending || on) return;
                  // A press on a field or the eye is its own; the rest of
                  // the row picks the way.
                  const target = event.target as HTMLElement;
                  if (target.closest("input, button, a")) return;
                  pick(way.id);
                }}
              >
                <RadioGroupItem id={radioId} value={way.id} />
                <label
                  htmlFor={radioId}
                  className={cn(
                    "cursor-pointer text-sm select-none",
                    on && "font-medium",
                  )}
                >
                  {way.label}
                </label>
                <span
                  className={cn(
                    "flex min-w-0 flex-wrap items-center gap-x-[5px] gap-y-1 font-mono text-[13px] max-sm:col-start-2 max-sm:col-end-[-1] max-sm:row-start-2",
                    on
                      ? "text-foreground col-start-3 col-end-[-1] motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-0.5 motion-safe:duration-200 motion-safe:ease-out"
                      : "text-muted-foreground",
                  )}
                >
                  {on ? (
                    <>
                      {own(way.id)}
                      {OWN[way.id] ? err(OWN[way.id] as Field) : null}
                      {err("value")}
                    </>
                  ) : (
                    <span>{EXAMPLE[way.id]}</span>
                  )}
                </span>
                {way.id === "bearer" && !on ? (
                  <span className="text-faint-foreground text-[12.5px] max-sm:col-start-3 max-sm:row-start-1">
                    Most common
                  </span>
                ) : null}
              </div>
            );
          })}
        </RadioGroup>
      </div>

      <div className={BLOCK}>
        <div className="flex min-h-5 items-baseline justify-between gap-3">
          <Label htmlFor={ids.host}>API host</Label>
          {canLimit ? (
            <button
              type="button"
              disabled={pending}
              aria-expanded={limited}
              aria-controls={limited ? ids.path : undefined}
              onClick={() => {
                if (limited) {
                  setPathOpen(false);
                  change({ path: "" });
                  setFocusOn("host");
                } else {
                  setPathOpen(true);
                  setFocusOn("path");
                }
              }}
              className={LINK_BUTTON}
            >
              {limited ? "Use on every path" : "Limit to a path"}
            </button>
          ) : null}
        </div>
        <div className="flex gap-2">
          <Input
            id={ids.host}
            ref={ref("host")}
            value={fields.host}
            onChange={(event) => set("host")(event.target.value)}
            placeholder="api.example.com"
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            aria-invalid={problems.host ? true : undefined}
            aria-describedby={described("host")}
            className="px-2.5 font-mono"
          />
          {limited ? (
            <Input
              id={ids.path}
              ref={ref("path")}
              value={fields.path}
              onChange={(event) => set("path")(event.target.value)}
              placeholder="/v1/*"
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
              aria-label="Path"
              aria-invalid={problems.path ? true : undefined}
              aria-describedby={described("path")}
              className="w-[200px] shrink-0 px-2.5 font-mono"
            />
          ) : null}
        </div>
        {err("host")}
        {limited ? err("path") : null}
      </div>

      <AddServiceFooter
        pending={pending}
        problem={problem}
        onCancel={onCancel}
      />
    </form>
  );
};

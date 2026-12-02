"use client";

import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { SecretInput } from "@/components/secret-input";
import type { OrgAppField } from "@/lib/api/v2-org-apps";

export interface OrgAppFieldInputProps {
  id: string;
  field: OrgAppField;
  /** What the person typed or picked. Never an answer's secret. */
  text: string;
  onChange: (text: string) => void;
  /** True when a secret is stored already, so this one may stay empty. */
  hasClientSecret: boolean;
  disabled: boolean;
}

/**
 * One setting of an app's OAuth app: a text field, a secret field, or a
 * small set of choices. A secret field shows only what is typed into it
 * now: nothing stored is ever put in it.
 */
export const OrgAppFieldInput = ({
  id,
  field,
  text,
  onChange,
  hasClientSecret,
  disabled,
}: OrgAppFieldInputProps) => {
  const labelId = `${id}-label`;
  const noteId = `${id}-note`;
  const picked = field.options?.find((option) => option.id === text);
  const note = field.isSecret
    ? hasClientSecret
      ? "Leave empty to keep the current one."
      : field.description
    : field.description;

  return (
    <div className="flex flex-col gap-2">
      <Label id={labelId} htmlFor={field.options ? undefined : id}>
        {field.label}
      </Label>
      {field.options ? (
        <ToggleGroup
          type="single"
          variant="segmented"
          aria-labelledby={labelId}
          aria-describedby={note ? noteId : undefined}
          value={text}
          disabled={disabled}
          // Clicking the chosen one again would empty it: keep one.
          onValueChange={(next) => {
            if (next) onChange(next);
          }}
        >
          {field.options.map((option) => (
            <ToggleGroupItem key={option.id} value={option.id}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : field.isSecret ? (
        <fieldset disabled={disabled} className="contents">
          <SecretInput
            id={id}
            aria-describedby={note ? noteId : undefined}
            value={text}
            onChange={(event) => onChange(event.target.value)}
            placeholder={field.placeholder ?? undefined}
          />
        </fieldset>
      ) : (
        <Input
          id={id}
          type="text"
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder ?? undefined}
          aria-describedby={note ? noteId : undefined}
          className="font-mono text-sm"
          autoComplete="off"
          spellCheck={false}
        />
      )}
      {note ? (
        <p id={noteId} className="text-muted-foreground text-xs">
          {note}
        </p>
      ) : null}
      {picked?.warning ? (
        <p className="text-ask-foreground text-xs">{picked.warning}</p>
      ) : null}
    </div>
  );
};

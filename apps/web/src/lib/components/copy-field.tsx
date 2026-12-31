"use client";

import { Check, Copy } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface CopyFieldProps {
  /** What is shown and copied. It is drawn here and kept nowhere else. */
  value: string;
  /** What the field is, for a screen reader. */
  label: string;
  /** What the button does, for a field among several ("Copy the
   *  command"): the button is then its icon alone. Left out, the button
   *  says "Copy". */
  copyLabel?: string;
  /** One line under the field, which changes once the value is copied. */
  hint?: (copied: boolean) => string;
  /** Take the keyboard when drawn: a value that appears in place of the
   *  button that made it (an auth key), so the keyboard is not lost. */
  autoFocus?: boolean;
}

/**
 * A value to copy: a read-only field with its Copy button. The field
 * selects itself on focus, so the value can be copied by hand where the
 * browser will not copy for us, and it is kept from autofill, spell check
 * and page translation, which would each send or change what it holds. The
 * button writes this field's value and nothing else.
 */
export const CopyField = ({
  value,
  label,
  copyLabel,
  hint,
  autoFocus,
}: CopyFieldProps) => {
  const { copied, copy } = useCopyToClipboard();
  const Icon = copied ? Check : Copy;
  return (
    <>
      <InputGroup>
        <InputGroupInput
          readOnly
          value={value}
          aria-label={label}
          className="font-mono text-xs"
          autoComplete="off"
          spellCheck={false}
          translate="no"
          autoFocus={autoFocus}
          onFocus={(event) => event.currentTarget.select()}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            aria-label={
              copyLabel === undefined
                ? undefined
                : copied
                  ? "Copied"
                  : copyLabel
            }
            onClick={() => void copy(value)}
          >
            <Icon aria-hidden="true" />
            {copyLabel === undefined && (copied ? "Copied" : "Copy")}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {hint && (
        <p className="text-muted-foreground text-sm" aria-live="polite">
          {hint(copied)}
        </p>
      )}
    </>
  );
};

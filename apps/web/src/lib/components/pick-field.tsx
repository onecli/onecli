"use client";

import { useId, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";

export interface Choice {
  id: string;
  label: string;
  /** Drawn before the label, in the menu and in the field once picked
   *  (a vault's tile). Decorative: the label alone names the choice. */
  icon?: ReactNode;
}

export interface PickFieldProps {
  /** The field's word, beside the choice. */
  label: string;
  choices: readonly Choice[];
  /**
   * A choice that makes a new one rather than picking one ("New vault for
   * Muse"). It closes the menu under a rule, a plus before it and its
   * words in the brand's ink, as New vault does in the vault switcher, so
   * it never reads as one more of `choices`. Picked, the field keeps the
   * plus.
   */
  create?: Omit<Choice, "icon">;
  /** The picked id. Empty: nothing is picked yet, and `placeholder` shows. */
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  /** Why the form cannot go on without a pick, under the field. */
  problem?: string | null;
  disabled?: boolean;
}

/**
 * A choice's words beside its icon. In the menu a long name wraps, so all
 * of it is read. In the field (`select-value`, one line) it ends in an
 * ellipsis rather than being cut off mid-letter.
 */
const CHOICE_LABEL = "min-w-0 in-data-[slot=select-value]:truncate";

/**
 * Pick one of a list, in one short row: the word, then a menu. Nothing is
 * picked until the person picks, unless `value` names one.
 */
export const PickField = ({
  label,
  choices,
  create,
  value,
  onChange,
  placeholder,
  problem = null,
  disabled = false,
}: PickFieldProps) => {
  const id = useId();
  const problemId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <Label htmlFor={id}>{label}</Label>
        <Select value={value} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger
            id={id}
            className="w-full max-sm:data-[size=default]:h-11 sm:w-56"
            aria-invalid={problem !== null}
            aria-describedby={problem ? problemId : undefined}
          >
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => (
              // Typeahead reads the label alone: an icon's own letters (a
              // vault tile's initial) would stand before the name.
              <SelectItem
                key={choice.id}
                value={choice.id}
                textValue={choice.label}
              >
                {choice.icon}
                <span className={CHOICE_LABEL}>{choice.label}</span>
              </SelectItem>
            ))}
            {create ? (
              <>
                {choices.length > 0 ? <SelectSeparator /> : null}
                {/* The words take the ink in the menu only: the field shows
                    what the item's text holds, the plus and the label. */}
                <SelectItem
                  value={create.id}
                  className="text-brand-ink focus:text-brand-ink font-medium"
                >
                  <Plus aria-hidden="true" className="text-brand-ink" />
                  <span className={CHOICE_LABEL}>{create.label}</span>
                </SelectItem>
              </>
            ) : null}
          </SelectContent>
        </Select>
      </div>
      {problem ? (
        <p id={problemId} role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  );
};

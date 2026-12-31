"use client";

import { CircleAlert, CircleCheck, KeyRound, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { useCheckSource } from "@/hooks/use-sources";
import type { KeySource } from "@/lib/api/v2-sources";
import { AppMark } from "@/lib/components/app-mark";
import { CUT_TEXT_FOCUS, CutTextTip } from "@/lib/components/cut-text-tip";
import { sourceIcon, sourceName } from "./source-providers";
import { CHECK_WORDS, labelPath } from "./source-words";

export interface PickedSourceRowProps {
  picked: KeySource;
  /** The connected source it reads from, to check it. Not known: no Check. */
  sourceId: string | null;
  /** Open the provider's picker again. Left out: no Change. */
  onChange?: () => void;
  /** Back to pasting a value. */
  onClear: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * A picked value, read only, where the value field was: the provider's
 * mark, the field's name, where it is (`vault / item`) in mono under it,
 * then Check, Change and X. Check asks whether the value can be read and
 * sent and says what it found in fixed words: never a value, a length or
 * a character.
 */
export const PickedSourceRow = ({
  picked,
  sourceId,
  onChange,
  onClear,
  disabled = false,
  className,
}: PickedSourceRowProps) => {
  const check = useCheckSource(sourceId ?? "");
  // An answer is about the reference it was asked for.
  const result = check.variables === picked.ref ? check.data : undefined;
  const label = picked.label ?? [];
  const field = label.at(-1) ?? picked.ref;
  const where = label.slice(0, -1);
  const icon = sourceIcon(picked.provider);
  const name = sourceName(picked.provider);

  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <div className="bg-card flex min-h-[30px] min-w-0 items-center gap-2 border py-0.5 pr-0.5 pl-2">
        {icon ? (
          <AppMark icon={icon} size={16} />
        ) : (
          <KeyRound aria-hidden="true" className="size-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 leading-tight">
          {/* A long name (an item titled in a paragraph) keeps to two
              lines, and says itself whole in a tooltip, to the pointer
              and the keyboard. */}
          <CutTextTip text={field}>
            <span
              tabIndex={0}
              className={cn(
                "line-clamp-2 font-sans text-[13px] wrap-anywhere",
                CUT_TEXT_FOCUS,
              )}
            >
              <span className="sr-only">From {name}: </span>
              {field}
            </span>
          </CutTextTip>
          {where.length > 0 ? (
            <CutTextTip text={labelPath(where)}>
              <span
                tabIndex={0}
                className={cn(
                  "text-muted-foreground line-clamp-2 font-mono text-xs wrap-anywhere",
                  CUT_TEXT_FOCUS,
                )}
              >
                {labelPath(where)}
              </span>
            </CutTextTip>
          ) : null}
        </span>
        {sourceId ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            loading={check.isPending}
            onClick={() => check.mutate(picked.ref)}
          >
            {check.isPending ? "Checking…" : "Check"}
          </Button>
        ) : null}
        {onChange ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={onChange}
          >
            Change
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Stop using ${name}`}
          disabled={disabled}
          onClick={onClear}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      {result ? (
        <p
          role="status"
          className={cn(
            "flex items-start gap-1.5 font-sans text-[13px]",
            result === "found" ? "text-muted-foreground" : "text-destructive",
          )}
        >
          {result === "found" ? (
            <CircleCheck
              aria-hidden="true"
              className="text-brand mt-0.5 size-3.5 shrink-0"
            />
          ) : (
            <CircleAlert
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
            />
          )}
          {CHECK_WORDS[result]}
        </p>
      ) : null}
    </div>
  );
};

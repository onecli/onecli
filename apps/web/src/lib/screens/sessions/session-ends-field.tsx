"use client";

import { useId } from "react";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { cn } from "@onecli/ui/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import {
  SESSION_END_OPTIONS,
  isSessionEndChoice,
  sessionEndDayBounds,
  type SessionEndChoice,
} from "./session-ends";

/** When a session ends, as the person is choosing it. */
export interface SessionEndDraft {
  choice: SessionEndChoice;
  /** The day of "On a date", as a date field holds it. "" until chosen. */
  day: string;
}

export interface SessionEndsFieldProps {
  value: SessionEndDraft;
  onChange: (next: SessionEndDraft) => void;
  /** Why the day cannot be the end, shown under it. Null: nothing to say. */
  dayProblem: string | null;
  disabled?: boolean;
  /** The field's word. Unset: "Ends". */
  label?: string;
  /** The line under "When I end it". Unset: what it means for a session's
   *  token. */
  noEndNote?: string;
  /** The word beside the choice, on one line, where the screen is wide
   *  enough: for a form of short rows. Unset: the word over it. */
  inline?: boolean;
}

/**
 * "Ends": a length of time, a day, or when the person ends it. The day
 * field shows only for "On a date", with the limits the API keeps (today
 * to 90 days on) as its own bounds.
 */
export const SessionEndsField = ({
  value,
  onChange,
  dayProblem,
  disabled,
  label = "Ends",
  noEndNote = "Its token works until someone ends the session.",
  inline = false,
}: SessionEndsFieldProps) => {
  const choiceId = useId();
  const dayId = useId();
  const problemId = useId();
  const bounds = sessionEndDayBounds();
  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn(
          "flex flex-col gap-2",
          inline && "sm:flex-row sm:items-center sm:justify-between sm:gap-4",
        )}
      >
        <Label htmlFor={choiceId}>{label}</Label>
        <Select
          value={value.choice}
          disabled={disabled}
          onValueChange={(next) => {
            if (isSessionEndChoice(next)) onChange({ ...value, choice: next });
          }}
        >
          <SelectTrigger
            id={choiceId}
            className={cn(
              "w-full",
              inline && "max-sm:data-[size=default]:h-11 sm:w-56",
            )}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SESSION_END_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {value.choice === "date" ? (
        <>
          <Label htmlFor={dayId} className="sr-only">
            The day it ends
          </Label>
          <Input
            id={dayId}
            type="date"
            value={value.day}
            min={bounds.min}
            max={bounds.max}
            disabled={disabled}
            className={cn(inline && "sm:ml-auto sm:w-56")}
            aria-invalid={dayProblem !== null}
            aria-describedby={dayProblem ? problemId : undefined}
            onChange={(event) =>
              onChange({ ...value, day: event.target.value })
            }
          />
          {dayProblem ? (
            <p
              id={problemId}
              role="alert"
              className={cn(
                "text-destructive text-sm",
                inline && "sm:text-right",
              )}
            >
              {dayProblem}
            </p>
          ) : (
            <p
              className={cn(
                "text-muted-foreground text-xs",
                inline && "sm:text-right",
              )}
            >
              It ends at the end of that day.
            </p>
          )}
        </>
      ) : value.choice === "never" ? (
        <p
          className={cn(
            "text-muted-foreground text-xs",
            inline && "sm:text-right",
          )}
        >
          {noEndNote}
        </p>
      ) : null}
    </div>
  );
};

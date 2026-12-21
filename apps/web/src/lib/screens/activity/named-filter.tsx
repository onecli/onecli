"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import type { Named } from "@/lib/api/v2-usage";
import { repeatedNames, shortId } from "./activity-words";

/** The select value that means "no filter". Not an id the API makes. */
export const ALL = "all";

/** A picked id that is not in the first page still shows, by its short id. */
const withPicked = (list: Named[], picked: string | null): Named[] =>
  picked && !list.some(({ id }) => id === picked)
    ? [...list, { id: picked, name: shortId(picked) }]
    : list;

export interface NamedFilterProps {
  /** What it narrows to, for a screen reader: "Vault". */
  label: string;
  /** The first choice, which takes the filter off: "All vaults". */
  allLabel: string;
  /** What can be picked: the first page of names. */
  items: Named[];
  /** The id picked, or null for all. */
  value: string | null;
  onChange: (next: string | null) => void;
  /** The trigger's width, the same as the page's skeleton draws. */
  className?: string;
}

/**
 * A filter over named things (the Vault filter): one of a list, or all of
 * them. Names are labels (two vaults can share one), so a name the list
 * has more than once shows the start of each one's id after it, quieter.
 */
export const NamedFilter = ({
  label,
  allLabel,
  items,
  value,
  onChange,
  className,
}: NamedFilterProps) => {
  const choices = withPicked(items, value);
  const repeated = repeatedNames(choices.map(({ name }) => name));
  const picked = choices.find(({ id }) => id === value);
  // A repeated name gives way, so the start of the id that tells it apart
  // stays whole in a narrow trigger and on a phone's list.
  const nameWithId = ({ id, name }: Named) => (
    <>
      <span className="min-w-0 truncate">{name}</span>{" "}
      <span className="text-muted-foreground shrink-0 font-mono text-xs">
        {shortId(id)}
      </span>
    </>
  );
  return (
    <Select
      value={value ?? ALL}
      onValueChange={(next) => onChange(next === ALL ? null : next)}
    >
      <SelectTrigger className={className} aria-label={label}>
        <SelectValue>
          {picked && repeated.has(picked.name) ? nameWithId(picked) : undefined}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id}>
            {repeated.has(choice.name) ? nameWithId(choice) : choice.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
};

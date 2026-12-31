"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { USAGE_SPANS, type UsageDays } from "@/lib/api/v2-usage";
import { usageDaysFrom, usageDaysLabel } from "./usage-days";

export interface UsageTimeFilterProps {
  value: UsageDays;
  onChange: (next: UsageDays) => void;
}

/**
 * The counts' Time filter: one of the spans the API counts over, shortest
 * first, named as the request log names its own ("Last 30 days").
 */
export const UsageTimeFilter = ({ value, onChange }: UsageTimeFilterProps) => (
  <Select
    value={String(value)}
    onValueChange={(next) => onChange(usageDaysFrom(next))}
  >
    <SelectTrigger className="w-40" aria-label="Time">
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      {USAGE_SPANS.map((days) => (
        <SelectItem key={days} value={String(days)}>
          {usageDaysLabel(days)}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

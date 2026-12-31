import {
  Ban,
  Check,
  CircleDashed,
  CircleOff,
  Hand,
  Shuffle,
} from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import type { Service } from "@/lib/api/v2-services";
import {
  briefSummaryWords,
  summaryWords,
  type SummaryTone,
} from "./service-words";

const MARKS = {
  allow: { variant: "allow", Icon: Check },
  ask: { variant: "ask", Icon: Hand },
  never: { variant: "never", Icon: Ban },
  mixed: { variant: "outline", Icon: Shuffle },
  off: { variant: "secondary", Icon: CircleOff },
  unset: { variant: "secondary", Icon: CircleDashed },
} as const satisfies Record<
  SummaryTone,
  { variant: React.ComponentProps<typeof Badge>["variant"]; Icon: typeof Check }
>;

export interface PermissionSummaryProps {
  summary: Service["permissionSummary"];
  /** A picker's line (`briefSummaryWords`): nothing when agents may use
   *  all of it, and no counts. */
  brief?: boolean;
}

/**
 * What agents may do with a service, in one short line for a list: a mark
 * and the words. The mark's colour and icon repeat what the words say, so
 * neither is the only sign.
 */
export const PermissionSummary = ({
  summary,
  brief = false,
}: PermissionSummaryProps) => {
  const words = brief ? briefSummaryWords(summary) : summaryWords(summary);
  if (words === null) return null;
  const { tone, text } = words;
  const { variant, Icon } = MARKS[tone];
  return (
    <Badge variant={variant} className="max-w-full font-normal">
      <Icon aria-hidden="true" />
      <span className="truncate">{text}</span>
    </Badge>
  );
};

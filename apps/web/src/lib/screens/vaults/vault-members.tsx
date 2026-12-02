import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@onecli/ui/components/avatar";
import { cn } from "@onecli/ui/lib/utils";
import { getInitials } from "@/lib/user-display";
import type { VaultMember } from "@/lib/api/v2-vaults";

/** How many faces the strip shows before folding the rest into "+N". */
const SHOWN = 4;

const TONES = [
  "bg-member-1",
  "bg-member-2",
  "bg-member-3",
  "bg-member-4",
] as const;

/** A steady colour per person, from their id, so a face keeps its colour
 *  from card to card. */
const toneOf = (id: string): string => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return TONES[hash % TONES.length] ?? TONES[0];
};

const circle =
  "ring-card grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold ring-2";

export interface VaultMembersProps extends React.ComponentProps<"ul"> {
  /** The first few people, as the API lists them. */
  members: VaultMember[];
  /** How many people in all, when more than are listed. */
  count?: number;
}

/**
 * The people on a vault as a stacked strip of circles: up to four, then
 * "+N" for the rest of `count`. A screen reader hears each name once; the
 * circles themselves are silent.
 */
export const VaultMembers = ({
  members,
  count = members.length,
  className,
  ...props
}: VaultMembersProps) => {
  if (members.length === 0) return null;
  const total = Math.max(count, members.length);
  const shown = total > SHOWN ? members.slice(0, SHOWN - 1) : members;
  const rest = total - shown.length;
  return (
    <ul
      aria-label="Members"
      className={cn("flex items-center", className)}
      {...props}
    >
      {shown.map((member, i) => (
        <li key={member.id} className={cn(i > 0 && "-ml-2")}>
          <Avatar
            role="img"
            aria-label={member.name}
            title={member.name}
            className="ring-card ring-2"
          >
            {member.image ? (
              <AvatarImage src={member.image} alt="" className="object-cover" />
            ) : null}
            <AvatarFallback
              className={cn(
                "text-[11px] font-semibold text-white",
                toneOf(member.id),
              )}
            >
              {getInitials(member.name, null)}
            </AvatarFallback>
          </Avatar>
        </li>
      ))}
      {rest > 0 ? (
        <li className="-ml-2">
          <span
            role="img"
            aria-label={`${rest} more`}
            title={members
              .slice(shown.length)
              .map((m) => m.name)
              .join(", ")}
            className={cn(circle, "bg-muted text-muted-foreground")}
          >
            +{rest}
          </span>
        </li>
      ) : null}
    </ul>
  );
};

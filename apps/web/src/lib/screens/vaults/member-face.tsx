import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@onecli/ui/components/avatar";
import { cn } from "@onecli/ui/lib/utils";
import { getInitials } from "@/lib/user-display";
import type { VaultMember } from "@/lib/api/v2-vaults";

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
  for (const char of id) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return TONES[hash % TONES.length] ?? TONES[0];
};

export interface MemberFaceProps {
  member: VaultMember;
  className?: string;
}

/**
 * One person's circle: their picture, else their initials on their own
 * colour. A screen reader hears their name.
 */
export const MemberFace = ({ member, className }: MemberFaceProps) => (
  <Avatar
    role="img"
    aria-label={member.name}
    title={member.name}
    className={className}
  >
    {member.image ? (
      <AvatarImage src={member.image} alt="" className="object-cover" />
    ) : null}
    <AvatarFallback
      className={cn("text-[11px] font-semibold text-white", toneOf(member.id))}
    >
      {getInitials(member.name, null)}
    </AvatarFallback>
  </Avatar>
);

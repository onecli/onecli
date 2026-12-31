import { Avatar, AvatarFallback } from "@onecli/ui/components/avatar";
import { getInitials } from "@/lib/user-display";
import { pictureProps } from "./picture-props";
import { PictureTip } from "./picture-tip";

export interface PersonInitialsProps {
  name: string | null;
  email?: string | null;
  /** What the picture says, to a screen reader and on hover, where the
   *  row does not name the person. Unset: beside their name, it says
   *  nothing. */
  label?: string;
  /** Its size. Unset: the size of a list row's tile. */
  className?: string;
}

/**
 * A person's picture: their initials on the brand green, round. The same
 * wherever a person is shown by initials: the account menus, the people
 * of a vault, and the agent sessions a person started.
 */
export const PersonInitials = ({
  name,
  email = null,
  label,
  className,
}: PersonInitialsProps) => (
  <PictureTip label={label}>
    <Avatar {...pictureProps(label)} className={className}>
      <AvatarFallback className="bg-brand text-brand-foreground text-[11px] font-semibold">
        {getInitials(name, email)}
      </AvatarFallback>
    </Avatar>
  </PictureTip>
);

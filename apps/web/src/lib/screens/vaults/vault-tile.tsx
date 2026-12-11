import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@onecli/ui/components/avatar";
import { cn } from "@onecli/ui/lib/utils";
import type { VaultColor } from "@onecli/api/lib/vault-colors";

/**
 * The one letter on a vault's tile: the first of its name, upper case.
 * "Engineering" is "E", "data ops" is "D". "?" for a name with no letter.
 */
export const vaultInitials = (name: string): string => {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : "?";
};

export interface VaultTileProps extends Omit<
  React.ComponentProps<"span">,
  "color"
> {
  name: string;
  /** The vault's image (`logoUrl`), drawn in place of the initials. Null
   *  or left out: the initials. */
  logoUrl?: string | null;
  /** The vault's saved colour (`color`). Null: a muted tile, for a vault
   *  whose colour this screen does not know. */
  color: VaultColor | null;
  /** `row`: a list row's tile, as tall as an agent's or a service's. */
  size?: "sm" | "row" | "md" | "lg";
}

const SIZES = {
  sm: "size-5 rounded-none text-[10px]",
  row: "size-8 rounded-none text-xs",
  md: "size-9 rounded-md text-sm",
  lg: "size-12 rounded-lg text-lg",
} as const;

/**
 * A vault's square. Its image when it has one, else its letter on the
 * vault's colour, one of six.
 * The initials also stand in while the image loads, and for good if it
 * cannot. The name always stands beside it, so the tile says nothing to a
 * screen reader.
 */
export const VaultTile = ({
  name,
  logoUrl = null,
  color,
  size = "md",
  className,
  ...props
}: VaultTileProps) => {
  const look = cn(
    "flex shrink-0 items-center justify-center font-medium select-none",
    color ? "text-white" : "bg-muted text-muted-foreground",
    SIZES[size],
  );
  const mark = vaultInitials(name);
  // The variable itself, not a class: a class made from a name is not
  // one Tailwind can find.
  const paint = color
    ? { backgroundColor: `var(--vault-${color})` }
    : undefined;
  if (!logoUrl) {
    return (
      <span
        aria-hidden="true"
        data-color={color ?? undefined}
        className={cn(look, className)}
        {...props}
        style={{ ...paint, ...props.style }}
      >
        {mark}
      </span>
    );
  }
  return (
    <Avatar
      aria-hidden="true"
      className={cn(SIZES[size], className)}
      {...props}
    >
      {/* Cropped to the square: an image fills its tile. */}
      <AvatarImage src={logoUrl} alt="" className="object-cover" />
      <AvatarFallback className={cn(look, "size-full")} style={paint}>
        {mark}
      </AvatarFallback>
    </Avatar>
  );
};

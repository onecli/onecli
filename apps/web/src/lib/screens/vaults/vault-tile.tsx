import { Lock } from "lucide-react";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@onecli/ui/components/avatar";
import { cn } from "@onecli/ui/lib/utils";

/**
 * Up to two letters for a vault's tile: the first
 * letters of two words or two of one word, the first upper and the second
 * lower. "Engineering" is "En", "Data Ops" is "Do".
 */
export const vaultInitials = (name: string): string => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const [first = "", second = ""] = words;
  const letters =
    words.length > 1
      ? `${[...first][0] ?? ""}${[...second][0] ?? ""}`
      : [...first].slice(0, 2).join("");
  return (
    letters.charAt(0).toLocaleUpperCase() + letters.slice(1).toLocaleLowerCase()
  );
};

export interface VaultTileProps extends React.ComponentProps<"span"> {
  name: string;
  /** The vault's image (`logoUrl`), drawn in place of the lock or
   *  initials. Null or left out: the lock or initials. */
  logoUrl?: string | null;
  /** The person's own personal vault: a lock on the brand green. Others:
   *  initials on teal. */
  personal?: boolean;
  /** `row`: a list row's tile, as tall as an agent's or an item's. */
  size?: "sm" | "row" | "md" | "lg";
}

const SIZES = {
  sm: "size-5 rounded-none text-[10px]",
  row: "size-8 rounded-none text-xs",
  md: "size-9 rounded-md text-sm",
  lg: "size-12 rounded-lg text-lg",
} as const;

const LOCK_SIZES = {
  sm: "size-3",
  row: "size-4",
  md: "size-4",
  lg: "size-6",
} as const;

/**
 * A vault's square. Its image when it has one, else one of two looks: the
 * person's own vault is a lock on the brand green, every shared vault is
 * its initials on teal. The lock or initials also stand in while the image
 * loads, and for good if it cannot. The name always stands beside it, so
 * the tile says nothing to a screen reader.
 */
export const VaultTile = ({
  name,
  logoUrl = null,
  personal = false,
  size = "md",
  className,
  ...props
}: VaultTileProps) => {
  const look = cn(
    "flex shrink-0 items-center justify-center font-medium select-none",
    personal
      ? "bg-brand text-brand-foreground"
      : "bg-vault-shared text-vault-shared-foreground",
    SIZES[size],
  );
  const mark = personal ? (
    <Lock className={LOCK_SIZES[size]} />
  ) : (
    vaultInitials(name)
  );
  const kind = personal ? "personal" : "shared";
  if (!logoUrl) {
    return (
      <span
        aria-hidden="true"
        data-kind={kind}
        className={cn(look, className)}
        {...props}
      >
        {mark}
      </span>
    );
  }
  return (
    <Avatar
      aria-hidden="true"
      data-kind={kind}
      className={cn(SIZES[size], className)}
      {...props}
    >
      {/* Cropped to the square: an image fills its tile. */}
      <AvatarImage src={logoUrl} alt="" className="object-cover" />
      <AvatarFallback className={cn(look, "size-full")}>{mark}</AvatarFallback>
    </Avatar>
  );
};

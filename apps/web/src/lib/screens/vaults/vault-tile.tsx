import { Lock } from "lucide-react";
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
  /** The person's own personal vault: a lock on the brand green. Others:
   *  initials on teal. */
  personal?: boolean;
  size?: "sm" | "md" | "lg";
}

const SIZES = {
  sm: "size-5 rounded-none text-[10px]",
  md: "size-9 rounded-md text-sm",
  lg: "size-12 rounded-lg text-lg",
} as const;

const LOCK_SIZES = {
  sm: "size-3",
  md: "size-4",
  lg: "size-6",
} as const;

/**
 * A vault's square. Two looks, and only two: the person's own vault is a
 * lock on the brand green, every shared vault is its initials on teal. The
 * name always stands beside it, so the tile says nothing to a screen reader.
 */
export const VaultTile = ({
  name,
  personal = false,
  size = "md",
  className,
  ...props
}: VaultTileProps) => (
  <span
    aria-hidden="true"
    data-kind={personal ? "personal" : "shared"}
    className={cn(
      "flex shrink-0 items-center justify-center font-medium",
      personal
        ? "bg-brand text-brand-foreground"
        : "bg-vault-shared text-vault-shared-foreground",
      SIZES[size],
      className,
    )}
    {...props}
  >
    {personal ? <Lock className={LOCK_SIZES[size]} /> : vaultInitials(name)}
  </span>
);

import type { VaultNumber } from "@/hooks/use-vault-numbers";
import { formatCount } from "./format-count";
import { StatTile } from "./stat-tile";
import { TileSkeleton } from "./tile-skeleton";

export interface VaultNumberTileProps {
  label: string;
  number: VaultNumber;
}

/** One of the Overview's four numbers: its skeleton while it is read, "?"
 *  when it could not be, else the count ("50+" when the API has more than
 *  the page that was counted). */
export const VaultNumberTile = ({ label, number }: VaultNumberTileProps) =>
  number.isError ? (
    <StatTile label={label} value="?" detail="Could not load" />
  ) : number.value === undefined ? (
    <TileSkeleton label={label} />
  ) : (
    <StatTile
      label={label}
      value={`${formatCount(number.value)}${number.more ? "+" : ""}`}
    />
  );

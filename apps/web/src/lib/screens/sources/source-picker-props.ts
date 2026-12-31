import type { KeySource, VaultSource } from "@/lib/api/v2-sources";

/** What every provider's picker takes. A picker reads names only and
 *  answers one reference, with the names it was picked by. */
export interface SourcePickerProps {
  vaultId: string;
  source: VaultSource;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (picked: Required<KeySource>) => void;
}

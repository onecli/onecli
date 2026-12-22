"use client";

import { useState } from "react";
import type { KeySource } from "@/lib/api/v2-sources";

/**
 * A key form's picked source. A pick belongs to the vault it was made in:
 * once the form's vault changes it reads as none, so a key never points
 * at another vault's secret manager.
 */
export const useKeySource = (vaultId: string | undefined) => {
  const [state, setState] = useState<{
    vaultId: string | undefined;
    source: KeySource | null;
  }>({ vaultId, source: null });
  const source = state.vaultId === vaultId ? state.source : null;
  const setSource = (next: KeySource | null) =>
    setState({ vaultId, source: next });
  return [source, setSource] as const;
};

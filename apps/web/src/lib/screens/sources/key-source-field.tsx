"use client";

import { useState, type ReactNode } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { usePickableSources } from "@/hooks/use-sources";
import type { KeySource, VaultSource } from "@/lib/api/v2-sources";
import { PickedSourceRow } from "./picked-source-row";
import { SourcePickButton } from "./source-pick-button";
import { SOURCE_PROVIDER_UI } from "./source-provider-ui";
import { isSourceProvider } from "./source-providers";

export interface KeySourceFieldProps {
  /** The vault the key goes into. None: the key can only be pasted. */
  vaultId: string | undefined;
  /** The key's host, for a picker that finds by website. */
  host: string;
  picked: KeySource | null;
  onPickedChange: (picked: KeySource | null) => void;
  disabled?: boolean;
  /** The field a value is pasted in. */
  children: ReactNode;
  className?: string;
}

/**
 * A key's value: pasted in `children`, or picked from a secret manager
 * connected to the vault, with the source button at the field's end. Once
 * picked, a read-only row takes the field's place. A person who cannot
 * manage the vault, or a vault with nothing connected, gets the field
 * alone.
 */
export const KeySourceField = ({
  vaultId,
  host,
  picked,
  onPickedChange,
  disabled = false,
  children,
  className,
}: KeySourceFieldProps) => {
  const sources = usePickableSources(vaultId);
  const [picking, setPicking] = useState<VaultSource | null>(null);
  const pickedFrom = picked
    ? (sources.find((source) => source.provider === picked.provider) ?? null)
    : null;
  const Picker =
    picking && isSourceProvider(picking.provider)
      ? SOURCE_PROVIDER_UI[picking.provider].Picker
      : null;

  return (
    <>
      {picked ? (
        <PickedSourceRow
          picked={picked}
          sourceId={pickedFrom?.id ?? null}
          onChange={pickedFrom ? () => setPicking(pickedFrom) : undefined}
          onClear={() => onPickedChange(null)}
          disabled={disabled}
          className={className}
        />
      ) : (
        <span className={cn("flex min-w-0 gap-1.5", className)}>
          <span className="min-w-0 flex-1">{children}</span>
          {sources.length > 0 ? (
            <SourcePickButton
              sources={sources}
              onChoose={setPicking}
              disabled={disabled}
            />
          ) : null}
        </span>
      )}
      {picking && Picker && vaultId ? (
        <Picker
          vaultId={vaultId}
          source={picking}
          host={host}
          open
          onOpenChange={(open) => {
            if (!open) setPicking(null);
          }}
          onPick={(next) => {
            onPickedChange(next);
            setPicking(null);
          }}
        />
      ) : null}
    </>
  );
};

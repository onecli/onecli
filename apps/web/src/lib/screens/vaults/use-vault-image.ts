"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useRemoveVaultLogo, useSetVaultLogo } from "@/hooks/use-vaults";
import { LOGO_ACCEPT, logoFileRefusal } from "@/lib/logo-file";
import { vaultWriteProblem, type VaultWrite } from "./vault-writes";

export interface VaultImage {
  /** An image is being set or removed. */
  busy: boolean;
  /** The picked file, drawn in the tile while it uploads. */
  preview: string | null;
  /** Opens the file picker. A picked image uploads at once. */
  choose: () => void;
  /** Takes the image away: the lock or initials come back. */
  remove: () => void;
  /** The hidden file input `choose` opens. Render it once. */
  input: React.ComponentProps<"input">;
}

/** A refused write, said as the vault's dialogs say it. */
const refused = (error: unknown, write: VaultWrite) => {
  const problem = vaultWriteProblem(error, write);
  toast.error(problem.message, {
    description: problem.requestId
      ? `Request id: ${problem.requestId}`
      : undefined,
  });
};

/**
 * Changing a vault's image, from its tile or its menu: one picker, one
 * upload in flight, and the picked file shown in the tile until the new
 * image takes its place.
 */
export const useVaultImage = (vaultId: string): VaultImage => {
  const upload = useSetVaultLogo();
  const removal = useRemoveVaultLogo();
  const picker = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  // A preview's object URL is let go once it is no longer drawn.
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );

  const busy = upload.isPending || removal.isPending;

  const pick = (file: File | undefined) => {
    if (!file) return;
    const refusal = logoFileRefusal(file);
    if (refusal) {
      toast.error(refusal);
      return;
    }
    setPreview(URL.createObjectURL(file));
    upload.mutate(
      { id: vaultId, file },
      {
        onError: (error) => refused(error, "set-image"),
        onSettled: () => setPreview(null),
      },
    );
  };

  return {
    busy,
    preview,
    // One change at a time: the menu stays open to a second pick.
    choose: () => {
      if (!busy) picker.current?.click();
    },
    remove: () => {
      if (busy) return;
      removal.mutate(vaultId, {
        onError: (error) => refused(error, "remove-image"),
      });
    },
    input: {
      ref: picker,
      type: "file",
      accept: LOGO_ACCEPT,
      hidden: true,
      onChange: (event) => {
        pick(event.target.files?.[0]);
        // The same file picked again still counts as a pick.
        event.target.value = "";
      },
    },
  };
};

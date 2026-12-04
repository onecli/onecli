"use client";

import { LoaderCircle, Pencil } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { VaultImage } from "./use-vault-image";
import { VaultTile } from "./vault-tile";

export interface EditableVaultTileProps {
  name: string;
  personal: boolean;
  logoUrl: string | null;
  /** The vault's image picker (`useVaultImage`), shared with its menu. */
  image: VaultImage;
}

/**
 * The vault's tile at the head of its page, as a button that changes its
 * image. A pencil on a dark wash shows on hover and keyboard focus, and a
 * spinner over the picked file while it uploads.
 */
export const EditableVaultTile = ({
  name,
  personal,
  logoUrl,
  image,
}: EditableVaultTileProps) => (
  <>
    {/* Beside the button, never inside it: a button holds no control. */}
    <input {...image.input} />
    {/* Busy, it keeps the keyboard (never `disabled`, which would drop
        it) and takes no second pick: `choose` waits. Its padding, taken
        back by the margin, makes it a 44px target around the 36px tile. */}
    <button
      type="button"
      aria-label="Change vault image"
      aria-busy={image.busy}
      aria-disabled={image.busy}
      onClick={image.choose}
      className="group/tile focus-visible:ring-ring relative -m-1 shrink-0 p-1 outline-none focus-visible:ring-2 aria-disabled:cursor-progress"
    >
      <VaultTile
        name={name}
        personal={personal}
        logoUrl={image.preview ?? logoUrl}
      />
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-1 flex items-center justify-center bg-black/55 text-white opacity-0 transition-opacity duration-150 group-hover/tile:opacity-100 group-focus-visible/tile:opacity-100 motion-reduce:transition-none",
          image.busy && "opacity-100",
        )}
      >
        {image.busy ? (
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
        ) : (
          <Pencil className="size-4" />
        )}
      </span>
    </button>
  </>
);

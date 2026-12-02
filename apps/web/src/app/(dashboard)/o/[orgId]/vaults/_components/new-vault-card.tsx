"use client";

import { Plus } from "lucide-react";

export interface NewVaultCardProps {
  onClick: () => void;
}

/** The grid's last card: a dashed square that opens New vault. */
export const NewVaultCard = ({ onClick }: NewVaultCardProps) => (
  <li className="flex">
    <button
      type="button"
      onClick={onClick}
      className="text-muted-foreground hover:border-border-strong hover:bg-card focus-visible:ring-ring flex min-h-44 w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed p-4 text-sm transition-colors outline-none focus-visible:ring-2"
    >
      <Plus aria-hidden="true" className="text-brand-ink mb-1 size-5" />
      <span className="text-brand-ink font-medium">New vault</span>
      <span>Shared with the people you pick</span>
    </button>
  </li>
);

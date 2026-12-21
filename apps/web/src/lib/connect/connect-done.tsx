import Link from "next/link";
import { shortVaultPath, vaultPath } from "@/lib/navigation";

export interface ConnectDoneProps {
  /** What was connected: "Gmail", or a key's name. */
  name: string;
  /** The vault it is in. Its name, once known, and its id for the link. */
  vault: { id: string; name: string | null };
  /** The vault's organization, when the caller knows it: the link then
   *  opens the vault at once. Without it, the short link finds it. */
  orgId?: string;
  /** It was there before this link: nothing new was connected. */
  already?: boolean;
}

/**
 * The end of a connect the person opened from an agent's link, full page:
 * what is connected where, that the tab can go, and one quiet way into the
 * vault. Nothing counts down and nothing moves on its own.
 */
export const ConnectDone = ({
  name,
  vault,
  orgId,
  already = false,
}: ConnectDoneProps) => {
  const where = vault.name ? vault.name : "your vault";
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center">
      <p role="status" className="text-sm font-medium text-balance">
        {already
          ? `${name} is already in ${where}.`
          : `${name} is connected to ${where}.`}
      </p>
      <p className="text-muted-foreground text-sm text-balance">
        You can close this tab and tell your agent.
      </p>
      <Link
        href={orgId ? vaultPath(orgId, vault.id) : shortVaultPath(vault.id)}
        className="text-muted-foreground hover:text-foreground text-xs underline decoration-foreground/20 underline-offset-2 transition-colors"
      >
        Open {where === "your vault" ? "the vault" : where}
      </Link>
    </div>
  );
};

import { VaultScreenSkeleton } from "./_components/vault-screen-skeleton";

/** A vault while its page loads: prefetched with the link, so it shows on
 *  the click. */
export default function VaultLoading() {
  return <VaultScreenSkeleton />;
}

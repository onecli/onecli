import { VaultOverviewSkeleton } from "./_components/vault-overview-skeleton";

/** A vault's Overview while its page loads: prefetched with the link, so
 *  it shows on the click. */
export default function VaultOverviewLoading() {
  return <VaultOverviewSkeleton />;
}

import { KeysScreenSkeleton } from "@/lib/screens/keys/keys-screen-skeleton";

/**
 * Settings > API keys while it loads, in its own picture. Its own boundary,
 * not only the one on `(tabs)`: Next prefetches a page down to a
 * boundary inside it, so this one makes the tab's click instant.
 */
export default function ApiKeysLoading() {
  return <KeysScreenSkeleton />;
}

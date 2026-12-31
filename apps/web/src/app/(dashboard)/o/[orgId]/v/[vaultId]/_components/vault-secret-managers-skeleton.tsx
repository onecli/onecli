import { PageHeader } from "@dashboard/page-header";
import { SourceListSkeleton } from "@/lib/screens/sources/source-list-skeleton";
import { SECRET_MANAGERS_TITLE } from "@/lib/screens/sources/source-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";

/** A vault's Secret managers while it loads, shaped like the page: the
 *  title with its note, then one row per secret manager. */
export const VaultSecretManagersSkeleton = () => (
  <ScreenSkeleton label="Loading secret managers">
    <PageHeader title={SECRET_MANAGERS_TITLE} about="secret-managers" />
    <SourceListSkeleton />
  </ScreenSkeleton>
);

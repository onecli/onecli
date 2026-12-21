import { Skeleton } from "@onecli/ui/components/skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { SOURCE_PROVIDERS } from "./source-providers";

/** The secret managers' card while it loads: one row per provider in the
 *  shape of `SourceRow` (the same wrapping, so on a phone the button sits
 *  on a line of its own here too): the name over its line, as tall as the
 *  row's words, and Connect at its own size, so the answer fills it in
 *  place. */
export const SourceListSkeleton = () => (
  <div aria-hidden="true" className="bg-card divide-y border">
    {SOURCE_PROVIDERS.map((provider) => (
      <div
        key={provider}
        className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3"
      >
        <Skeleton className="size-8 shrink-0 rounded-md" />
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1 py-0.5">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-3 w-44 max-w-full" />
        </div>
        <ButtonSkeleton label="Connect" size="sm" />
      </div>
    ))}
  </div>
);

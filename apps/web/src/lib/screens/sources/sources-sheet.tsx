"use client";

import { Button } from "@onecli/ui/components/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@onecli/ui/components/sheet";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useSources } from "@/hooks/use-sources";
import { SOURCE_PROVIDERS } from "@/lib/api/gateway-sources";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { SourceRow } from "./source-row";
import { sheetIntro } from "./source-words";

export interface SourcesSheetProps {
  vault: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "External sources": the password managers a vault's agent sessions can fetch
 * credentials from. A side panel of the vault's page. Nothing is asked of
 * the API or the gateway before it opens, and every call it makes names
 * this vault.
 */
export const SourcesSheet = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: SourcesSheetProps) => {
  const sources = useSources(vault.id, { enabled: open });
  const requestId = sources.isError ? requestIdOf(sources.error) : null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="overflow-y-auto"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetHeader>
          <SheetTitle>External sources</SheetTitle>
          <SheetDescription className="break-words">
            {sheetIntro(vault.name)}
          </SheetDescription>
        </SheetHeader>

        <div className="px-4 pb-4">
          {sources.isPending ? (
            <div
              role="status"
              aria-label="Loading external sources"
              className="flex flex-col gap-3"
            >
              {/* One per row the loaded list shows, so nothing moves. */}
              {SOURCE_PROVIDERS.map((provider) => (
                <Skeleton key={provider} className="h-14 w-full" />
              ))}
            </div>
          ) : sources.isError ? (
            isNotYours(sources.error) ? (
              <p role="alert" className="text-muted-foreground text-sm">
                You cannot see this vault&apos;s external sources.
              </p>
            ) : (
              <div role="alert" className="flex flex-col items-start gap-3">
                <p className="text-sm">
                  Could not load the external sources.
                  <RequestIdLine
                    requestId={requestId}
                    className="text-muted-foreground"
                  />
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={sources.isFetching}
                  onClick={() => void sources.refetch()}
                >
                  {sources.isFetching ? "Trying…" : "Try again"}
                </Button>
              </div>
            )
          ) : (
            <ul className="divide-y rounded-md border">
              {SOURCE_PROVIDERS.map((provider) => (
                <SourceRow
                  key={provider}
                  vault={vault}
                  provider={provider}
                  source={
                    sources.data.find((row) => row.provider === provider) ??
                    null
                  }
                />
              ))}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
};

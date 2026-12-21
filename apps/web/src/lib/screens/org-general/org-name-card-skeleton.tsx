import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { ORG_NAME_LINE } from "./org-general-words";

/** `OrgNameCard` while the page loads: its words (the owner's line),
 *  and grey fields, so the card lands at its own height. */
export const OrgNameCardSkeleton = () => (
  <section aria-hidden="true" className="bg-card rounded-lg border">
    <div className="flex flex-col gap-4 p-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium">Name</h2>
        {/* The owner's line, as most who open this page see it: it
            wraps where theirs does. */}
        <p className="text-muted-foreground text-sm">{ORG_NAME_LINE}</p>
      </div>
      <div className="grid gap-2">
        <Label>Organization name</Label>
        <Skeleton className="h-8 w-full" />
      </div>
      <div className="grid gap-2">
        <Label>Organization ID</Label>
        <Skeleton className="h-8 w-full" />
      </div>
      {/* The owner's Cancel and Save. */}
      <div className="flex justify-end gap-2">
        <ButtonSkeleton label="Cancel" outline />
        <ButtonSkeleton label="Save" />
      </div>
    </div>
  </section>
);

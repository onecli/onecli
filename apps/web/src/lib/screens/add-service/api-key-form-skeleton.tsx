import { Skeleton } from "@onecli/ui/components/skeleton";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";

/** The ways to send a key that are not picked: one row each. */
const OTHER_WAYS = [0, 1, 2];

/** `ApiKeyForm` for a host a link named, while its vault is read: its
 *  fields, its rows and its two buttons at their heights. On a phone a row
 *  has what it sends on a line of its own, so it is taller there. */
export const ApiKeyFormSkeleton = () => (
  <div className="flex flex-col gap-4">
    <div className="flex flex-col gap-2">
      <Skeleton className="h-3.5 w-12" />
      <Skeleton className="h-8 w-full" />
    </div>
    <div className="flex flex-col gap-1.5">
      <Skeleton className="my-0.5 h-4 w-16" />
      <div className="border">
        <div className="flex h-[62.5px] items-center px-3 max-sm:h-[94.5px]">
          <Skeleton className="h-4 w-32" />
        </div>
        {OTHER_WAYS.map((way) => (
          <div
            key={way}
            className="border-border-soft flex h-[42px] items-center border-t px-3 max-sm:h-[63.25px]"
          >
            <Skeleton className="h-4 w-32" />
          </div>
        ))}
      </div>
    </div>
    <div className="flex flex-col gap-1.5">
      <Skeleton className="my-0.5 h-4 w-16" />
      <Skeleton className="h-8 w-full" />
    </div>
    <DialogFooter className="pt-4 sm:justify-between">
      <Skeleton className="my-0.5 h-4 w-20 self-center" />
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <ButtonSkeleton label="Cancel" outline />
        <ButtonSkeleton label="Add service" />
      </div>
    </DialogFooter>
  </div>
);

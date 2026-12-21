import { buttonVariants } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { TOUCH_ICON_CLASS } from "@/lib/components/touch-target-classes";

/** `VaultRowMenu`'s button while its page loads: the same size classes
 *  (44px on a touch screen), so what stands beside it does not move. */
export const VaultRowMenuSkeleton = () => (
  <Skeleton
    aria-hidden="true"
    data-button-skeleton=""
    className={cn(
      buttonVariants({ variant: null, size: "icon-sm" }),
      TOUCH_ICON_CLASS,
    )}
  />
);

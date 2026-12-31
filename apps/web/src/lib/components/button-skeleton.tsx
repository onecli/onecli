import type { LucideIcon } from "lucide-react";
import { buttonVariants } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";

export interface ButtonSkeletonProps {
  /** The button's words: they size the shape and are never seen. */
  label: string;
  /** The button's icon, when it has one before its words. */
  icon?: LucideIcon;
  size?: "default" | "sm" | "lg";
  /** An outline button: its 1px border is part of its width. */
  outline?: boolean;
  /** The button's own extra size classes (a touch height, a width). */
  className?: string;
}

/**
 * A button while its page loads: a grey block of the button's own size,
 * made from the button's size classes and its words drawn unseen, so the
 * page lands on it without a jump. Hidden from a screen reader: the page
 * says it is loading.
 */
export const ButtonSkeleton = ({
  label,
  icon: Icon,
  size = "default",
  outline = false,
  className,
}: ButtonSkeletonProps) => (
  <Skeleton
    aria-hidden="true"
    data-button-skeleton=""
    className={cn(
      buttonVariants({ variant: null, size }),
      "text-transparent",
      outline && "border border-transparent",
      className,
    )}
  >
    {Icon ? <Icon /> : null}
    {label}
  </Skeleton>
);

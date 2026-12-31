import { Skeleton } from "@onecli/ui/components/skeleton";

export interface FieldRowSkeletonProps {
  /** What a screen reader hears while the field loads. */
  label: string;
}

/** A short field row while what it offers is read: its word, then its
 *  value, in the shape of `PickField`. */
export const FieldRowSkeleton = ({ label }: FieldRowSkeletonProps) => (
  <div aria-busy="true" className="flex items-center justify-between gap-4">
    <span className="sr-only">{label}</span>
    <Skeleton className="h-4 w-12" />
    <Skeleton className="h-9 w-56" />
  </div>
);

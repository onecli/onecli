import { Skeleton } from "@onecli/ui/components/skeleton";

/** The copy mark under "Copy the prompt" before it can copy: a bar the
 *  icon's size, where the icon goes, on a line's height. */
export const CopyPromptIconSkeleton = () => (
  <Skeleton aria-hidden="true" className="my-[3px] size-3.5" />
);

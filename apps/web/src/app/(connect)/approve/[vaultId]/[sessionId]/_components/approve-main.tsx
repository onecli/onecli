import { cn } from "@onecli/ui/lib/utils";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";

/** Leave 16px each side on a phone, and start near the top in landscape
 *  so the answers leave room to read the request. */
export const ApproveMain = ({
  className,
  ...props
}: React.ComponentProps<"main">) => (
  <ConnectMain
    className={cn(
      "max-sm:-mx-2 max-sm:w-[calc(100%+1rem)] max-sm:shrink-0 short:-mt-3",
      className,
    )}
    {...props}
  />
);

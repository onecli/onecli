import { cn } from "@onecli/ui/lib/utils";

export interface PictureWireProps {
  /** Its word under the wire. */
  label: string;
  /** Which half of the call's trip its dot runs: to OneCLI, or on. */
  run: "wire-in" | "wire-out";
  /** The dot's colour. */
  dotClassName: string;
}

/**
 * A wire of How it works, and a dot that runs along it. The dot's track
 * is the wire less the dot, so the keyframes' 100% stops it at the end.
 * The track itself slides past the wire's end as it runs, so the wire
 * clips it sideways: unclipped, it widens the dialog each loop and the
 * dialog jumps.
 */
export const PictureWire = ({ label, run, dotClassName }: PictureWireProps) => (
  <div className="bg-border relative mt-5 h-px overflow-x-clip">
    <span className={cn("absolute -top-1 left-0 w-[calc(100%-8px)]", run)}>
      <span className={cn("block size-2", dotClassName)} />
    </span>
    <span className="text-muted-foreground absolute top-2 left-1/2 -translate-x-1/2 text-[11px] whitespace-nowrap max-sm:hidden">
      {label}
    </span>
  </div>
);

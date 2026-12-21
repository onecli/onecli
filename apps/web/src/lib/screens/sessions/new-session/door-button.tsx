import { ChevronRight } from "lucide-react";
import { AppMark } from "@/lib/components/app-mark";

export interface DoorMark {
  icon: string;
  darkIcon?: string;
}

export interface DoorButtonProps {
  /** Its glyph, before the words. */
  glyph: React.ReactNode;
  title: string;
  /** One line under the title. */
  line: string;
  /** Up to three marks that say what is behind it. */
  marks?: readonly DoorMark[];
  onClick: () => void;
}

/** One way in, on the first step: a row that opens its step. */
export const DoorButton = ({
  glyph,
  title,
  line,
  marks = [],
  onClick,
}: DoorButtonProps) => (
  <button
    type="button"
    onClick={onClick}
    className="group hover:bg-accent/60 focus-visible:ring-ring/30 flex w-full items-center gap-3.5 px-4 py-3.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-inset"
  >
    <span
      aria-hidden="true"
      className="bg-muted flex size-10 shrink-0 items-center justify-center [&_svg]:size-5"
    >
      {glyph}
    </span>
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-[15px] font-semibold">{title}</span>
      <span className="text-muted-foreground text-[13px]">{line}</span>
    </span>
    {marks.length > 0 ? (
      <span aria-hidden="true" className="flex gap-1 max-sm:hidden">
        {marks.map((mark) => (
          <span
            key={mark.icon}
            className="bg-background flex size-[26px] items-center justify-center border"
          >
            <AppMark icon={mark.icon} darkIcon={mark.darkIcon} size={15} />
          </span>
        ))}
      </span>
    ) : null}
    <ChevronRight
      aria-hidden="true"
      className="text-muted-foreground size-[18px] shrink-0 transition-transform group-hover:translate-x-0.5"
    />
  </button>
);

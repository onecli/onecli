import { OutsideLink } from "./outside-link";

export interface LlmRowProps {
  /** The row's name, or, when the row is open, its field. */
  label: React.ReactNode;
  link: { href: string; words: string; onClick?: () => void };
  /** The control at the end, in a column as wide as the widest one. */
  control: React.ReactNode;
  /** A line under the row: a hint, or what went wrong. */
  note?: React.ReactNode;
}

/**
 * One method line of a provider: its name, where to get it, and its control.
 * They sit in the same columns on every line, so the links and the controls
 * of a block line up whatever their words, and a line that opens into a
 * field keeps its link and its place. A phone has no room for three
 * columns: the link goes under the name, and the field keeps the width.
 */
export const LlmRow = ({ label, link, control, note }: LlmRowProps) => (
  <div className="grid min-h-[52px] grid-cols-[minmax(0,1fr)_6rem] items-center gap-x-3 gap-y-1 px-4 py-2 sm:grid-cols-[minmax(0,1fr)_auto_6rem] sm:gap-x-5">
    <div className="min-w-0 text-sm">{label}</div>
    <div className="col-start-1 row-start-2 sm:col-start-2 sm:row-start-1">
      <OutsideLink href={link.href} onClick={link.onClick}>
        {link.words}
      </OutsideLink>
    </div>
    <div className="col-start-2 row-span-2 row-start-1 flex justify-end gap-1 sm:col-start-3 sm:row-span-1">
      {control}
    </div>
    {note ? <div className="col-span-2 pt-1 sm:col-span-3">{note}</div> : null}
  </div>
);

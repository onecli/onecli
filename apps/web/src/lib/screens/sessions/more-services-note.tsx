export interface MoreServicesNoteProps {
  /** How many the picker lists. Undefined: not read yet. */
  listed: number | undefined;
}

/**
 * Under a picker of a vault that holds more services than a session can
 * be given at its start: the list is cut, and where the rest are added.
 */
export const MoreServicesNote = ({ listed }: MoreServicesNoteProps) => (
  <p className="text-muted-foreground text-sm">
    This vault has more services than one session can be given at the start. The
    first {listed} are listed. Add others from the session&rsquo;s page.
  </p>
);

import { dayOf, momentOf, timeOf } from "./session-words";

/**
 * A moment in one of a session's facts: the day, and the time on the line
 * under it, so a narrow fact never breaks inside the time. The whole
 * moment is the element's title.
 */
export const SessionMoment = ({ iso }: { iso: string }) => (
  <time dateTime={iso} title={momentOf(iso)} className="flex flex-col">
    <span>{dayOf(iso)}</span>
    <span className="text-muted-foreground text-xs">{timeOf(iso)}</span>
  </time>
);

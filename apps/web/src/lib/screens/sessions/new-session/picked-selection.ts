/**
 * What the picker keeps for the ids a person ticked: `null` (every
 * service, the CLI's default) only when every service the session could
 * be given was read and all of them are ticked. Otherwise the ids, so a
 * session never gets a service the picker did not show.
 */
export const pickedSelection = (
  next: ReadonlySet<string>,
  all: readonly { id: string }[],
  everyRead: boolean,
): ReadonlySet<string> | null =>
  everyRead && all.every((s) => next.has(s.id)) ? null : next;

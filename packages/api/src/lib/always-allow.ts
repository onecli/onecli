/**
 * When a held approval offers "Always allow", shared by the API (the write
 * path refuses what the buttons never offered), the dashboard card and the
 * Slack card, so every surface draws the same buttons.
 *
 * The rule follows what Claude does for its tool permissions: everything is
 * offered, including deletes, except an action that REACHES another person,
 * because once it is sent it cannot be taken back and every instance
 * deserves a look. Reaching someone is read off the request's path words
 * and the card's title (the gateway's summary action, "Send email", "Reply
 * to", "Share calendar"), never off an app table: a new app gets the right
 * buttons on day one, and an unknown request is offered.
 *
 * This module is imported by the browser bundle: keep it free of server-only
 * imports.
 */

/** Words that mean the request reaches a person (an email, a message, a
 * notification, an invitation, a share, a call, a public post). A word is
 * matched whole, so `sender_id` or `postgres` never trip it, and
 * `drafts/send`, `messages/send`, `send_email`, `sendMail` all do. */
const REACH_WORDS = new Set([
  "send",
  "sent",
  "reply",
  "replies",
  "forward",
  "publish",
  "notify",
  "notifications",
  "invite",
  "invites",
  "invitations",
  "share",
  "shares",
  "sms",
  "call",
  "calls",
  "dm",
  "dms",
  "tweet",
  "tweets",
  "retweet",
  "broadcast",
  "announce",
  "mail",
  "email",
  "emails",
  "mailer",
  "message",
  "messages",
  "chat",
  "post",
  "posts",
]);

/** The path minus its query string, split into words on `/`, `_`, `-`, `.`
 * and camelCase boundaries, lowercased. A trailing format suffix
 * (`Messages.json`, `.xml`) is dropped so the thing named is the last word. */
const FORMAT_SUFFIXES = new Set(["json", "xml", "html", "txt", "csv"]);
const pathWords = (path: string): string[] => {
  const words = path
    .split("?")[0]!
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const last = words[words.length - 1];
  if (last && FORMAT_SUFFIXES.has(last)) words.pop();
  return words;
};

/** Words from a card title ("Send email", "Reply to and solve"). */
const titleWords = (title: string): string[] =>
  title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** A path that only READS one of those things (`GET .../messages/123`) does
 * not reach anyone; neither does a write whose path only names the thing
 * being edited (`PATCH .../messages/123` to add a label) - except that a
 * message, post or chat CREATED by the request is delivered, so a POST whose
 * last path word names one is treated as reaching someone. */
const CREATED_THING_WORDS = new Set([
  "message",
  "messages",
  "post",
  "posts",
  "chat",
  "mail",
  "email",
  "emails",
  "tweet",
  "tweets",
  "dm",
  "dms",
  "sms",
  "call",
  "calls",
  "notifications",
  "invites",
  "invitations",
  "shares",
  // A comment notifies the thread's watchers and anyone it mentions.
  "comment",
  "comments",
]);

/** Words naming who may reach a resource. Granting or changing that access
 * (Drive `permissions`, Calendar `acl`, a repository's `collaborators`, a
 * space's `members`, an event's `attendees`) notifies the person, so ANY
 * write but a delete there reaches someone: `PUT .../collaborators/alex`
 * invites Alex. Taking access away (a DELETE) is offered. */
const ACCESS_WORDS = new Set([
  "permissions",
  "acl",
  "collaborators",
  "members",
  "memberships",
  "attendees",
  "invites",
  "invitations",
  "shares",
]);

/** A calendar event with attendees is sent to them as an invitation (and a
 * deleted meeting as a cancellation), and the path cannot say whether it has
 * any: every calendar event write counts (`.../calendars/primary/events`,
 * Graph's `/me/events`). */
const isCalendarEventWrite = (words: readonly string[]): boolean =>
  words.includes("events") &&
  words.some((w) => w === "calendar" || w === "calendars" || w === "me");

/** The words that mean "reach" wherever they appear in a write's path. */
const isActionWord = (w: string): boolean =>
  REACH_WORDS.has(w) && !CREATED_THING_WORDS.has(w);

export interface AlwaysAllowCandidate {
  method: string;
  /** Request path, query string allowed. */
  path: string;
  /** The card's title (the gateway's `summary.action`), when known. */
  title?: string | null;
  /** The app service's catalog tool the request hit, named by the
   * gateway when a permission row that asks for it held the request. This is
   * the permission an Always allow click flips to allowed; without one
   * there is nothing to flip, and the button is not offered. */
  alwaysAllowTool?: { serviceId: string; toolId: string } | null;
}

/**
 * Does the request reach another person? False for every read; for a write,
 * true when the path carries a reach verb (`send`, `reply`, `forward`,
 * `publish`, `share`, `invite`, `notify`...) anywhere, or ends in a thing
 * that is delivered on creation (`POST .../messages`, `POST .../comments`),
 * or writes a calendar event, or (for anything but a delete) changes who has
 * access, or when the card's title says so ("Send email").
 */
export const reachesSomeone = (c: AlwaysAllowCandidate): boolean => {
  const method = c.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return false;
  }
  const words = pathWords(c.path);
  if (words.some(isActionWord)) return true;
  if (method === "POST") {
    const last = words[words.length - 1];
    if (last && CREATED_THING_WORDS.has(last)) return true;
  }
  if (isCalendarEventWrite(words)) return true;
  if (method !== "DELETE" && words.some((w) => ACCESS_WORDS.has(w))) {
    return true;
  }
  if (c.title) {
    const t = titleWords(c.title);
    // The title's first word is its verb ("Send email", "Reply to"); a verb
    // alone decides, and "Share"/"Invite"/"Publish" read the same anywhere.
    const verb = t[0];
    if (verb && isActionWord(verb)) return true;
  }
  return false;
};

/**
 * Whether a card for these requests offers "Always allow": every request on
 * it must name a tool to move (the dialog's "Needs approval" row for
 * that action becomes "Allowed"), and none may reach another person.
 * Admin-ness is the server's check, not this one's.
 */
export const offersAlwaysAllow = (
  requests: readonly AlwaysAllowCandidate[],
): boolean =>
  requests.length > 0 &&
  requests.every((r) => !!r.alwaysAllowTool?.toolId && !reachesSomeone(r));

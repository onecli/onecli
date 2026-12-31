import type { V2Approval } from "@/lib/api/v2-approvals";

/** The main line when the API has no words for what the call does. */
export const SEND_A_REQUEST = "Send a request";

export type RequestRow = V2Approval["request"]["details"][number];

/** A waiting request, said once: each fact in one place. */
export interface RequestReading {
  /** What it does: "Create issue". */
  action: string;
  /** What it makes or changes, whole: the issue's title. Null: none named. */
  name: string | null;
  /** Where it goes: a repository, or who an email is to. Null: the app, or
   *  the host, is all there is to say. */
  where: string | null;
  /** The rows still to read. None says again what is said above, or what
   *  the request's own line says. */
  rows: readonly RequestRow[];
}

/** The mail apps. Their To row is who the message goes to: the gateway
 *  reads it from the message itself. */
const MAIL_APPS = new Set(["gmail", "outlook-mail"]);

/** The rows that can hold the name the gateway puts in the action: its own
 *  list (`NAME_KEYS` in `summary/src/nested.rs`), as it labels them. */
const NAME_LABELS = new Set([
  "Title",
  "Subject",
  "Name",
  "Full name",
  "Display name",
  "Developer name",
  "Label",
  "Master label",
  "Summary",
]);

/** The rows that name the thing even when the action does not. A GraphQL
 *  call (Linear, `gh issue create`) has its fields inside `input`. */
const TITLE_LABELS = new Set(["Title", "Subject", "Input › Title"]);

/** How much of a name the gateway puts in the action. */
const NAME_IN_ACTION_MAX = 80;
/** Longer than this, a value is read in a row and not beside the action. */
const WHERE_MAX = 80;

const characters = (text: string): string[] => Array.from(text);

/** A name as the gateway writes it in the action: one line, cut with "…". */
const nameInAction = (text: string): string => {
  const line = text.split(/\s+/).filter(Boolean).join(" ");
  const all = characters(line);
  return all.length <= NAME_IN_ACTION_MAX
    ? line
    : `${all.slice(0, NAME_IN_ACTION_MAX - 1).join("")}…`;
};

/** "Create issue Fix the login" without "Fix the login". Null: the action
 *  does not hold that name as words of its own. */
const actionWithout = (action: string, name: string): string | null => {
  const at = name === "" ? -1 : action.indexOf(` ${name}`);
  if (at < 1) return null;
  const rest = action.slice(at + 1 + name.length);
  return rest === "" || rest.startsWith(" ")
    ? action.slice(0, at) + rest
    : null;
};

/** The names a row can hold: its text, and for an edit ("Old → New") the
 *  new one. Either can have an arrow of its own, so the longest comes
 *  first. */
const namesIn = (text: string): string[] => {
  const parts = text.split(" → ");
  return parts.map((_, at) => parts.slice(at).join(" → "));
};

/** The last word of a row's label: a value inside another is labelled by
 *  its path ("Metadata › Name"). */
const ownLabel = (label: string): string => label.split(" › ").at(-1) ?? label;

const isOneLine = (text: string): boolean => !text.includes("\n");

/** The rows that name one record of a repository ("acme/web#42"), and what
 *  its path calls such a record. */
const RECORD_KINDS = new Map([
  ["Issue", "issues"],
  ["Pull request", "pulls"],
]);

/** The part of a request's path that a row stands for: a repository is its
 *  own, "acme/web#42" is `acme/web/issues/42`. Null: it stands for none. */
const partOfPath = ({ label, text }: RequestRow): string | null => {
  if (label === "Repository") return text;
  const kind = RECORD_KINDS.get(label);
  const [, repository, number] = text.match(/^([^#]+)#(\d+)$/) ?? [];
  return kind && repository ? `${repository}/${kind}/${number}` : null;
};

/**
 * Whether a row says where the request goes, in words that can stand where
 * its host would. A row's text can be the agent's own, so it is taken only
 * when it is what the request really does: a repository, an issue or a pull
 * request its path names, or who a mail app's message is to. In any other request a field with that
 * label may be one its API never reads. It stays a row, and the host says
 * where the request goes.
 */
const saysWhere =
  (app: string | null, path: string) =>
  (row: RequestRow): boolean => {
    const { label, text } = row;
    if (app === null || !isOneLine(text)) return false;
    if (characters(text).length > WHERE_MAX) return false;
    if (label === "To") return MAIL_APPS.has(app);
    const part = partOfPath(row);
    return (
      part !== null && `${path.replace(".git/", "/")}/`.includes(`/${part}/`)
    );
  };

/**
 * A waiting request read once over: what it does, what it names, where it
 * goes, and the rows left. The gateway's rows say some of it twice, and
 * the bell and the approve page both leave the second time out:
 *
 * - The action ends with the name of what it makes, cut to one line, and
 *   the row of that name says it whole. The row's is the one kept.
 * - The Endpoint row is the path of the request's own line.
 * - A Repo row beside a Repository row is the first half of it.
 * - A pull request's Merge row says its Head and its Base.
 *
 * An email to more people than its To row holds says "and others", and
 * keeps their rows.
 *
 * Nothing is dropped that is not said elsewhere: a row that does not match
 * stays, and so does an action this cannot take apart.
 */
export const readRequest = ({
  app,
  request,
}: Pick<V2Approval, "app" | "request">): RequestReading => {
  const said = request.action?.trim() || SEND_A_REQUEST;
  const { details } = request;
  const [path = ""] = request.path.split("?");
  const whereRow = details.find(saysWhere(app, path));
  const textOf = (label: string) =>
    details.find((row) => row.label === label)?.text ?? "";
  const mergeSaysBoth =
    textOf("Merge") === `${textOf("Head")} into ${textOf("Base")}`;
  const others =
    whereRow?.label === "To" &&
    details.some(({ label }) => label === "Cc" || label === "Bcc");

  let action = said;
  let nameRow = details.find((row) => {
    if (row === whereRow || !NAME_LABELS.has(ownLabel(row.label))) return false;
    const without = namesIn(row.text)
      .map((name) => actionWithout(said, nameInAction(name)))
      .find((rest) => rest !== null);
    if (without === undefined) return false;
    action = without;
    return true;
  });
  nameRow ??= details.find(
    (row) => TITLE_LABELS.has(row.label) && isOneLine(row.text),
  );

  const saidAlready = (row: RequestRow): boolean =>
    row === whereRow ||
    row === nameRow ||
    (row.label === "Endpoint" && row.text === path) ||
    ((row.label === "Head" || row.label === "Base") && mergeSaysBoth) ||
    (row.label === "Repo" &&
      whereRow?.label === "Repository" &&
      `${whereRow.text}/`.startsWith(`${row.text}/`));

  return {
    action,
    name: nameRow?.text ?? null,
    where: whereRow ? `${whereRow.text}${others ? " and others" : ""}` : null,
    rows: details.filter((row) => !saidAlready(row)),
  };
};

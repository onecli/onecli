import type { GatewayPendingApproval } from "./gateway-approvals";

/** A change to records the gateway drew as a table (Salesforce's record
 *  writes): what one request creates, updates or deletes, record by record. */
type GatewayRecordChange = NonNullable<
  NonNullable<GatewayPendingApproval["summary"]>["bulk"]
>;

type Row = GatewayRecordChange["rows"][number];

/** A row of an approval's details, before it is cut to size. */
type DetailRow = { label: string; value: string };

type Summary = NonNullable<GatewayPendingApproval["summary"]>;

/** The most rows answered for one request, and their length. */
const DETAILS_MAX = 50;
const DETAIL_LABEL_MAX = 120;
const DETAIL_TEXT_MAX = 3000;
/** The longest one record of a change to records reads: its fields are
 *  what the person approves, so this is far past what a record sets in
 *  practice, and a cut past it is said. */
const RECORD_TEXT_MAX = 50_000;

/** The most records one request's rows show: the gateway's own cap for
 *  one card, so in practice every record. */
const RECORDS_MAX = 200;

/**
 * What a change does to one field of one record, or null when the record
 * leaves the field alone. What the field holds now is said only when the
 * gateway read a value there: it leaves an empty field and one it could
 * not read alike (a record it failed to read among others it read), so
 * neither is claimed as empty.
 */
const fieldText = (
  change: GatewayRecordChange,
  row: Row,
  index: number,
): string | null => {
  const read = change.oldValuesRead ? row.old?.[index] : null;
  const now = read && read.trim() !== "" ? read : null;
  if (change.kind === "delete") return now;
  const next = row.new?.[index];
  if (next === undefined || next === null) return null;
  if (change.kind === "create") return next.trim() === "" ? "(empty)" : next;
  const after = next.trim() === "" ? "(cleared)" : next;
  if (now === null) return after;
  if (now === next) return `${next} (unchanged)`;
  return `${now} → ${after}`;
};

/** One record as label and text pairs: its id, the columns that say who
 *  it is, then each field the request sets (or, for a delete, holds). */
const recordPairs = (
  change: GatewayRecordChange,
  row: Row,
): [string, string][] => {
  const pairs: [string, string][] = [];
  // A new record's id is only its place in the list.
  if (change.kind !== "create" && row.id !== "") {
    pairs.push(["Record ID", row.id]);
  }
  (change.context ?? []).forEach((column, index) => {
    const value = row.context?.[index];
    if (value) pairs.push([column.label, value]);
  });
  change.fields.forEach((field, index) => {
    const text = fieldText(change, row, index);
    if (text !== null) pairs.push([field.label, text]);
  });
  return pairs;
};

/**
 * A change to records, as the rows a person reads before answering: every
 * record and every value it sets. The rows stand in for the gateway's own
 * detail rows, which for such a change only count or repeat them.
 *
 * One record reads as its fields, a row each, under its name when the
 * gateway read it. A list reads as a row per record, named, with its
 * fields as lines. Fields past the gateway's column cap are named, never
 * dropped silently.
 */
export const recordRows = (change: GatewayRecordChange): DetailRow[] => {
  const { rows, objectLabel } = change;
  const out: DetailRow[] = [];
  const [only, ...others] = rows;
  if (only && others.length === 0) {
    // A new record's name is made of its own fields, shown below it.
    const name = change.kind === "create" ? undefined : only.name?.trim();
    if (name) out.push({ label: objectLabel, value: name });
    for (const [label, value] of recordPairs(change, only)) {
      out.push({ label, value });
    }
  } else {
    rows.slice(0, RECORDS_MAX).forEach((row, index) => {
      out.push({
        label: row.name?.trim() || `${objectLabel} ${index + 1}`,
        value: recordPairs(change, row)
          .map(([label, value]) => `${label}: ${value}`)
          .join("\n"),
      });
    });
    if (rows.length > RECORDS_MAX) {
      out.push({
        label: "Not shown",
        value: `${rows.length - RECORDS_MAX} more records`,
      });
    }
  }
  if (change.hiddenFields && change.hiddenFields.length > 0) {
    out.push({ label: "Also sets", value: change.hiddenFields.join(", ") });
  }
  return out;
};

/** Text past `max` is cut, and the cut says how much it left out: what a
 *  person approves is never shortened without a word. */
const cut = (text: string, max: number): string =>
  text.length > max
    ? `${text.slice(0, max)}… (${(text.length - max).toLocaleString("en-US")} more characters not shown)`
    : text;

/**
 * The rows a person reads before answering a request. A change to records
 * is read record by record, whatever the gateway's own rows say of it,
 * with every field each record sets. Any row still too long says what it
 * leaves out.
 */
export const approvalDetails = (
  summary: Summary | null | undefined,
): { label: string; text: string }[] => {
  const bulk = summary?.bulk;
  const rows = bulk
    ? recordRows(bulk)
    : (summary?.details ?? []).slice(0, DETAILS_MAX);
  const textMax = bulk ? RECORD_TEXT_MAX : DETAIL_TEXT_MAX;
  return rows.map((row) => ({
    label: cut(row.label, DETAIL_LABEL_MAX),
    text: cut(row.value, textMax),
  }));
};

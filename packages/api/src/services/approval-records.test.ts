import { describe, expect, it } from "vitest";
import { approvalDetails, recordRows } from "./approval-records";

type Change = Parameters<typeof recordRows>[0];

const contacts = (over: Partial<Change> = {}): Change => ({
  kind: "create",
  objectLabel: "Contact",
  fields: [{ label: "First name" }, { label: "Last name" }, { label: "Email" }],
  rows: [
    { id: "1", name: "Ada Lovelace", new: ["Ada", "Lovelace", "ada@x.test"] },
    { id: "2", new: ["Alan", "Turing", null] },
  ],
  oldValuesRead: false,
  ...over,
});

describe("recordRows", () => {
  it("a list of new records reads as a row per record, with every value it sets", () => {
    expect(recordRows(contacts())).toEqual([
      {
        label: "Ada Lovelace",
        value: "First name: Ada\nLast name: Lovelace\nEmail: ada@x.test",
      },
      // No name: its place in the list. A field it does not set is left out.
      { label: "Contact 2", value: "First name: Alan\nLast name: Turing" },
    ]);
  });

  it("an update says what each field holds now and becomes, when the gateway read it", () => {
    const rows = recordRows({
      kind: "update",
      objectLabel: "Contact",
      fields: [{ label: "Mailing country" }, { label: "Phone" }],
      context: [{ label: "Account" }],
      rows: [
        {
          id: "003A",
          name: "Ada Lovelace",
          new: ["Canada", ""],
          old: ["France", "555"],
          context: ["Acme"],
        },
        // Its phone: not read, or empty. The gateway sends both as null.
        { id: "003B", new: ["Canada", "556"], old: ["Canada", null] },
      ],
      oldValuesRead: true,
    });
    expect(rows).toEqual([
      {
        label: "Ada Lovelace",
        value:
          "Record ID: 003A\nAccount: Acme\nMailing country: France → Canada\nPhone: 555 → (cleared)",
      },
      {
        label: "Contact 2",
        value:
          "Record ID: 003B\nMailing country: Canada (unchanged)\nPhone: 556",
      },
    ]);
  });

  it("an update the gateway could not read says only the new values", () => {
    expect(
      recordRows({
        kind: "update",
        objectLabel: "Contact",
        fields: [{ label: "Phone" }],
        // An `old` sent with nothing read means nothing.
        rows: [
          { id: "003A", new: ["555"], old: ["1"] },
          { id: "003B", new: [""] },
        ],
        oldValuesRead: false,
      }),
    ).toEqual([
      { label: "Contact 1", value: "Record ID: 003A\nPhone: 555" },
      { label: "Contact 2", value: "Record ID: 003B\nPhone: (cleared)" },
    ]);
  });

  it("a delete names each record and what it holds now", () => {
    expect(
      recordRows({
        kind: "delete",
        objectLabel: "Contact",
        fields: [{ label: "Email" }],
        rows: [
          { id: "003A", name: "Ada Lovelace", old: ["ada@x.test"] },
          { id: "003B", old: [null] },
        ],
        oldValuesRead: true,
      }),
    ).toEqual([
      {
        label: "Ada Lovelace",
        value: "Record ID: 003A\nEmail: ada@x.test",
      },
      { label: "Contact 2", value: "Record ID: 003B" },
    ]);
  });

  it("one record reads as its fields, a row each, under its name", () => {
    expect(
      recordRows({
        kind: "update",
        objectLabel: "Opportunity",
        fields: [{ label: "Amount" }],
        rows: [{ id: "006A", name: "Big deal", new: ["900"], old: ["100"] }],
        oldValuesRead: true,
      }),
    ).toEqual([
      { label: "Opportunity", value: "Big deal" },
      { label: "Record ID", value: "006A" },
      { label: "Amount", value: "100 → 900" },
    ]);
  });

  it("one new record reads as its fields alone: its name is made of them", () => {
    expect(
      recordRows(
        contacts({
          fields: [{ label: "Last name" }, { label: "Email" }],
          rows: [{ id: "1", name: "Hopper", new: ["Hopper", "g@x.test"] }],
        }),
      ),
    ).toEqual([
      { label: "Last name", value: "Hopper" },
      { label: "Email", value: "g@x.test" },
    ]);
  });

  it("names the fields the gateway's table left out, and the records past its cap", () => {
    const many = Array.from({ length: 203 }, (_, index) => ({
      id: String(index + 1),
      new: ["x"],
    }));
    const rows = recordRows(
      contacts({
        fields: [{ label: "Title" }],
        rows: many,
        hiddenFields: ["Fax", "Department"],
      }),
    );
    expect(rows).toHaveLength(202);
    expect(rows.at(-2)).toEqual({
      label: "Not shown",
      value: "3 more records",
    });
    expect(rows.at(-1)).toEqual({
      label: "Also sets",
      value: "Fax, Department",
    });
  });
});

describe("approvalDetails", () => {
  const many = (n: number): Change => ({
    kind: "create",
    objectLabel: "Contact",
    fields: Array.from({ length: n }, (_, i) => ({ label: `Field ${i}` })),
    rows: [1, 2].map((id) => ({
      id: String(id),
      new: Array.from({ length: n }, () => "x".repeat(100)),
    })),
    oldValuesRead: false,
  });

  // 40 fields of 100 characters each: past the 3,000 a plain row keeps.
  it("keeps every field of a record in a list, however many it sets", () => {
    const [first] = approvalDetails({ bulk: many(40) });
    expect(first?.text).toContain("Field 39: ");
    expect(first?.text).not.toContain("not shown");
  });

  it("says plainly what a long row leaves out, never cutting it silently", () => {
    const [row] = approvalDetails({
      details: [{ label: "Body", value: "y".repeat(3_500) }],
    });
    expect(row?.text.startsWith("y".repeat(3_000))).toBe(true);
    expect(row?.text).toContain("500 more characters not shown");
  });
});

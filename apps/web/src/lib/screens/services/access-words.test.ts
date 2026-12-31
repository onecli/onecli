import { describe, expect, it } from "vitest";
import type { PermissionLevel, Service } from "@/lib/api/v2-services";
import { accessWords } from "./access-words";
import { aSummary } from "./service-fixtures";

type Summary = Service["permissionSummary"];

const counts = (allow = 0, ask = 0, never = 0) => ({ allow, ask, never });

/** An app, by its tools' levels and the level of every other request. */
const app = (
  read: ReturnType<typeof counts>,
  write: ReturnType<typeof counts>,
  service: Summary["service"],
): Summary =>
  aSummary({
    service,
    allow: read.allow + write.allow,
    ask: read.ask + write.ask,
    never: read.never + write.never,
    read,
    write,
  });

const plain = (access: PermissionLevel) => ({ access, mix: null });

describe("Read and Write in a list row", () => {
  it.each([
    ["allow", "allow", "Agents can read and write."],
    ["ask", "ask", "Every call needs approval."],
    ["never", "never", "Agents cannot use this service."],
    [null, "never", "No level is set yet, so agents cannot use this service."],
  ] as const)("a key at %s is %s on both sides", (level, access, text) => {
    expect(accessWords(aSummary({ service: level }))).toEqual({
      read: plain(access),
      write: plain(access),
      text,
    });
  });

  it.each([
    ["allow", counts(9), counts(6), "Agents can read and write."],
    ["ask", counts(0, 9), counts(0, 6), "Every call needs approval."],
    [
      "never",
      counts(0, 0, 9),
      counts(0, 0, 6),
      "Agents cannot use this service.",
    ],
  ] as const)(
    "an app with every tool and other request at %s says it once",
    (level, read, write, text) => {
      expect(accessWords(app(read, write, level))).toEqual({
        read: plain(level),
        write: plain(level),
        text,
      });
    },
  );

  it("says each side apart, and what other requests get", () => {
    expect(accessWords(app(counts(9), counts(0, 6), "ask"))).toEqual({
      read: plain("allow"),
      write: plain("ask"),
      text: "Read tools are allowed. Write tools need approval. Other requests need approval.",
    });
    expect(accessWords(app(counts(9), counts(0, 0, 6), "never"))).toEqual({
      read: plain("allow"),
      write: plain("never"),
      text: "Read tools are allowed. Write tools are blocked. Other requests are blocked.",
    });
    expect(accessWords(app(counts(9), counts(6), "never"))).toEqual({
      read: plain("allow"),
      write: plain("allow"),
      text: "Read tools are allowed. Write tools are allowed. Other requests are blocked.",
    });
  });

  it("gives each side its own other requests, when the two differ", () => {
    const split = (
      write: ReturnType<typeof counts>,
      otherReads: PermissionLevel,
      otherWrites: PermissionLevel,
    ) =>
      accessWords({
        // `service` is the stricter of the two: neither side reads it.
        ...app(counts(9), write, "never"),
        otherReads,
        otherWrites,
      });
    // The stricter one is not shown for the side that is open.
    expect(split(counts(0, 0, 6), "never", "allow")).toEqual({
      read: plain("allow"),
      write: { access: "allow", mix: ["allow", "never"] },
      text: "Read tools are allowed. Write tools are blocked. Other reads are blocked. Other writes are allowed.",
    });
    // Nor does an open one open the other side.
    expect(split(counts(0, 0, 6), "allow", "never")).toEqual({
      read: plain("allow"),
      write: plain("never"),
      text: "Read tools are allowed. Write tools are blocked. Other reads are allowed. Other writes are blocked.",
    });
    // Every tool at one level is not the whole service while one differs.
    expect(split(counts(6), "allow", "ask").text).toBe(
      "Read tools are allowed. Write tools are allowed. Other reads are allowed. Other writes need approval.",
    );
  });

  it("splits a side whose tools are not all at one level", () => {
    expect(accessWords(app(counts(8, 0, 1), counts(3, 4, 2), "never"))).toEqual(
      {
        read: { access: "allow", mix: ["allow", "never"] },
        write: { access: "allow", mix: ["allow", "ask", "never"] },
        text: "Read tools: 8 allowed, 1 blocked. Write tools: 3 allowed, 4 need approval, 2 blocked. Other requests are blocked.",
      },
    );
  });

  it("one allowed tool is enough for the check, however many wait or are blocked", () => {
    expect(
      accessWords(app(counts(1, 20), counts(1, 0, 20), "never")),
    ).toMatchObject({
      read: { access: "allow", mix: ["allow", "ask"] },
      write: { access: "allow", mix: ["allow", "never"] },
    });
  });

  describe("never says less gets through than does", () => {
    it("blocked tools, and other requests that pass", () => {
      expect(accessWords(app(counts(9), counts(0, 0, 6), "allow"))).toEqual({
        read: plain("allow"),
        write: { access: "allow", mix: ["allow", "never"] },
        text: "Read tools are allowed. Write tools are blocked. Other requests are allowed.",
      });
      expect(accessWords(app(counts(0, 0, 9), counts(0, 0, 6), "ask"))).toEqual(
        {
          read: { access: "ask", mix: ["ask", "never"] },
          write: { access: "ask", mix: ["ask", "never"] },
          text: "Read tools are blocked. Write tools are blocked. Other requests need approval.",
        },
      );
    });

    it("tools that wait, and other requests that do not", () => {
      expect(accessWords(app(counts(9), counts(0, 6), "allow"))).toEqual({
        read: plain("allow"),
        write: { access: "allow", mix: ["allow", "ask"] },
        text: "Read tools are allowed. Write tools need approval. Other requests are allowed.",
      });
    });

    it("an app with no tool that writes: a write is another request", () => {
      // As Google Analytics and Granola are when connected.
      expect(accessWords(app(counts(3), counts(), "allow"))).toEqual({
        read: plain("allow"),
        write: plain("allow"),
        text: "Agents can read and write.",
      });
      expect(accessWords(app(counts(3), counts(), "ask"))).toEqual({
        read: plain("allow"),
        write: plain("ask"),
        text: "Read tools are allowed. Other requests need approval.",
      });
    });
  });

  it("other requests that get no further than the tools leave a side whole", () => {
    expect(accessWords(app(counts(9), counts(6), "ask"))).toMatchObject({
      read: plain("allow"),
      write: plain("allow"),
    });
  });

  it("a level that is not set gives other requests nothing", () => {
    expect(accessWords(app(counts(9), counts(), null))).toEqual({
      read: plain("allow"),
      write: plain("never"),
      text: "Read tools are allowed. Other requests are blocked.",
    });
  });

  describe("a side the connection was given no permission for", () => {
    // Gmail with only "Read emails" ticked, everything allowed when it was
    // connected: the write tools are not counted, so only this says it.
    it("is missing, whatever other requests get, and the other side stands", () => {
      expect(
        accessWords({
          ...app(counts(7), counts(), "allow"),
          ungranted: ["write"],
        }),
      ).toEqual({
        read: plain("allow"),
        write: { access: "missing", mix: null },
        text: "Read tools are allowed. Write tools are missing a permission. Other reads are allowed.",
      });
      expect(
        accessWords({
          ...app(counts(), counts(0, 1), "allow"),
          ungranted: ["read"],
        }),
      ).toEqual({
        read: { access: "missing", mix: null },
        write: { access: "allow", mix: ["allow", "ask"] },
        text: "Read tools are missing a permission. Write tools need approval. Other writes are allowed.",
      });
    });

    it("both: agents cannot use the service", () => {
      expect(
        accessWords({
          ...app(counts(), counts(), "allow"),
          ungranted: ["read", "write"],
        }),
      ).toEqual({
        read: { access: "missing", mix: null },
        write: { access: "missing", mix: null },
        text: "Permissions are missing, so agents cannot use this service.",
      });
    });
  });

  it("a database has no other requests: its own level says nothing", () => {
    const database = (
      read: ReturnType<typeof counts>,
      write: ReturnType<typeof counts>,
    ) => accessWords({ ...app(read, write, "allow"), exhaustive: true });
    expect(database(counts(1), counts(0, 0, 2))).toEqual({
      read: plain("allow"),
      write: plain("never"),
      text: "Read tools are allowed. Write tools are blocked.",
    });
    expect(database(counts(1), counts(0, 1, 1))).toEqual({
      read: plain("allow"),
      write: { access: "ask", mix: ["ask", "never"] },
      text: "Read tools are allowed. Write tools: 1 needs approval, 1 blocked.",
    });
    expect(database(counts(0, 1), counts(0, 2)).text).toBe(
      "Every call needs approval.",
    );
  });
});

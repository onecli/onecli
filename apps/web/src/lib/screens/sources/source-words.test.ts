import { describe, expect, it } from "vitest";
import {
  GatewaySourceError,
  SOURCE_PROVIDERS,
  type SourceFailure,
} from "@/lib/api/gateway-sources";
import {
  SOURCE_FIELDS,
  SOURCE_ICONS,
  SOURCE_NAMES,
  disconnectEffect,
  disconnectTitle,
  pairProblem,
  sheetIntro,
  sourceUse,
  standingOf,
  statusLine,
  statusNotes,
  unpairProblem,
} from "./source-words";

const KINDS: SourceFailure[] = [
  "rejected",
  "malformed",
  "not_yours",
  "no_answer",
  "unreachable",
  "failed",
];

const PLANTED = "ops_planted-service-account-token-0123456789";

describe("the names and fields", () => {
  it("names every password manager, each with an icon of the dashboard's own", () => {
    expect(SOURCE_NAMES).toEqual({
      bitwarden: "Bitwarden",
      onepassword: "1Password",
      keepersecurity: "Keeper Security",
    });
    for (const provider of SOURCE_PROVIDERS) {
      expect(SOURCE_ICONS[provider]).toMatch(/^\/icons\/[a-z-]+\.(svg|png)$/);
      expect(SOURCE_FIELDS[provider].guide).toMatch(/^https:\/\//);
    }
  });

  // The API says which kind a pairing is (`sessionsCanList`): the words
  // name no password manager, so a third one reads right.
  it("says how a pairing is used, by the API's word for it", () => {
    expect(sourceUse(true)).toBe(
      "An agent session uses it only when it was started with it, or given it after.",
    );
    expect(sourceUse(false)).toBe(
      "A key that points at it works for every agent session that has the key.",
    );
  });

  it("names the vault, and says nothing of how each one is used", () => {
    expect(sheetIntro("Engineering")).toBe(
      "The password managers Engineering can fetch credentials from. They are fetched on demand. Nothing is stored in OneCLI.",
    );
  });
});

describe("standingOf", () => {
  it("is not connected when the API lists no pairing, whatever the gateway says", () => {
    expect(standingOf(false, undefined)).toBe("not_connected");
    expect(standingOf(false, { paired: true, reachable: true })).toBe(
      "not_connected",
    );
  });

  it("claims only a stored pairing while the gateway has not answered", () => {
    expect(standingOf(true, undefined)).toBe("paired");
  });

  it("is connected only when the gateway says it is reachable", () => {
    expect(standingOf(true, { paired: true, reachable: true })).toBe(
      "connected",
    );
    expect(standingOf(true, { paired: true, reachable: false })).toBe(
      "not_reachable",
    );
    expect(standingOf(true, { paired: false, reachable: false })).toBe(
      "not_reachable",
    );
  });
});

describe("statusLine", () => {
  it("says since which day, from when the pairing was made", () => {
    expect(statusLine("2026-11-04T10:00:00.000Z")).toMatch(
      /^Connected .*2026$/,
    );
  });

  it("says Not connected for no pairing", () => {
    expect(statusLine(null)).toBe("Not connected");
  });

  it("says only Connected for a time that cannot be read", () => {
    expect(statusLine("not a time")).toBe("Connected");
  });
});

describe("pairProblem", () => {
  const SAYS = [
    [
      "onepassword",
      "rejected",
      "1Password did not accept this token. Check it and try again.",
    ],
    [
      "bitwarden",
      "rejected",
      "Bitwarden did not accept this pairing code. Check it and try again.",
    ],
    ["onepassword", "malformed", "Enter a service account token."],
    [
      "bitwarden",
      "malformed",
      "This is not a whole pairing code. Paste all of it.",
    ],
    [
      "onepassword",
      "not_yours",
      "You cannot change this vault's external sources.",
    ],
    [
      "bitwarden",
      "not_yours",
      "You cannot change this vault's external sources.",
    ],
    [
      "onepassword",
      "no_answer",
      "1Password did not answer. Check that it is running and try again.",
    ],
    [
      "bitwarden",
      "no_answer",
      "Bitwarden did not answer. Check that it is running and try again.",
    ],
    [
      "onepassword",
      "unreachable",
      "Could not reach the gateway. Nothing changed. Try again.",
    ],
    [
      "bitwarden",
      "unreachable",
      "Could not reach the gateway. Nothing changed. Try again.",
    ],
    [
      "onepassword",
      "failed",
      "Could not connect 1Password. Nothing changed. Try again.",
    ],
    [
      "bitwarden",
      "failed",
      "Could not connect Bitwarden. Nothing changed. Try again.",
    ],
    [
      "keepersecurity",
      "rejected",
      "Keeper Security did not accept this token or configuration. Check it and try again.",
    ],
    [
      "keepersecurity",
      "malformed",
      "Enter the one-time access token or configuration.",
    ],
    [
      "keepersecurity",
      "not_yours",
      "You cannot change this vault's external sources.",
    ],
    [
      "keepersecurity",
      "no_answer",
      "Keeper Security did not answer. Try again in a moment.",
    ],
    [
      "keepersecurity",
      "unreachable",
      "Could not reach the gateway. Nothing changed. Try again.",
    ],
    [
      "keepersecurity",
      "failed",
      "Could not connect Keeper Security. Nothing changed. Try again.",
    ],
  ] as const;

  it.each(SAYS)("%s, %s", (provider, kind, says) => {
    expect(pairProblem(provider, new GatewaySourceError(kind))).toBe(says);
  });

  it("the table above holds every kind for every password manager", () => {
    const pinned = SAYS.map(([provider, kind]) => `${provider} ${kind}`);
    const every = SOURCE_PROVIDERS.flatMap((provider) =>
      KINDS.map((kind) => `${provider} ${kind}`),
    );
    expect([...pinned].sort()).toEqual([...every].sort());
  });

  it("says its one fallback for an error that is not the client's, with none of its words", () => {
    const says = pairProblem("onepassword", new Error(`boom ${PLANTED}`));
    expect(says).toBe(
      "Could not connect 1Password. Nothing changed. Try again.",
    );
    expect(pairProblem("onepassword", PLANTED)).not.toContain(PLANTED);
    expect(pairProblem("bitwarden", { kind: "rejected" })).toBe(
      "Could not connect Bitwarden. Nothing changed. Try again.",
    );
  });
});

describe("unpairProblem", () => {
  it("has its three sentences", () => {
    expect(
      unpairProblem("bitwarden", new GatewaySourceError("not_yours")),
    ).toBe("You cannot change this vault's external sources.");
    expect(
      unpairProblem("bitwarden", new GatewaySourceError("unreachable")),
    ).toBe("Could not reach the gateway. Nothing changed. Try again.");
    for (const kind of [
      "rejected",
      "malformed",
      "no_answer",
      "failed",
    ] as const) {
      expect(unpairProblem("onepassword", new GatewaySourceError(kind))).toBe(
        "Could not disconnect 1Password. Nothing changed. Try again.",
      );
    }
  });

  it("says its fallback for an error that is not the client's, with none of its words", () => {
    expect(unpairProblem("bitwarden", new Error(PLANTED))).toBe(
      "Could not disconnect Bitwarden. Nothing changed. Try again.",
    );
  });
});

describe("the disconnect dialog's words", () => {
  it("names the password manager and the vault", () => {
    expect(disconnectTitle("bitwarden", "Engineering")).toBe(
      "Disconnect Bitwarden from Engineering?",
    );
    expect(disconnectTitle("onepassword", "Engineering")).toBe(
      "Disconnect 1Password from Engineering?",
    );
    expect(disconnectEffect("Engineering", true)).toBe(
      "The agent sessions on Engineering that were given it stop getting credentials from it on their next request.",
    );
    expect(disconnectEffect("Engineering", false)).toBe(
      "The keys on Engineering that point at it stop working on the next request.",
    );
    // Its row was not read: the words true of both kinds.
    expect(disconnectEffect("Engineering", undefined)).toBe(
      "Agent sessions on Engineering stop getting credentials from it on their next request.",
    );
  });
});

describe("statusNotes", () => {
  const ok = { paired: true, reachable: true };

  it("says nothing without detail, or before the gateway answers", () => {
    expect(statusNotes("keepersecurity", ok)).toEqual([]);
    expect(statusNotes("keepersecurity", undefined)).toEqual([]);
  });

  it("says a connected source shares no records", () => {
    expect(
      statusNotes("keepersecurity", { ...ok, reason: "no_records" })[0],
    ).toContain("shares no records");
  });

  it("names the reference an agent could not read, and why", () => {
    const [note] = statusNotes("keepersecurity", {
      ...ok,
      resolveError: { ref: "keeper://U/field/f", message: "no such field" },
    });
    expect(note).toContain("keeper://U/field/f");
    expect(note).toContain("no such field");
  });
});

import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedClasses,
  ungrantedTools,
} from "./tool-grants";
import { gmail } from "./gmail";

const G = "https://www.googleapis.com/auth/";
const IDENTITY = ["openid", `${G}userinfo.email`, `${G}userinfo.profile`];

const toolsOf = (provider: string, category: "read" | "write") =>
  (getAppPermissionDefinition(provider)?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

/** The tools a grant leaves usable, sorted. */
const usable = (provider: string, scopes: string[]) => {
  const out = ungrantedTools(provider, scopes);
  return [...toolsOf(provider, "read"), ...toolsOf(provider, "write")]
    .filter((tool) => !out.has(tool))
    .sort();
};

describe("ungrantedClasses", () => {
  it("says the side a sign-in was given nothing for", () => {
    const gmail = (...scopes: string[]) =>
      ungrantedClasses("gmail", [...IDENTITY, ...scopes]);
    expect(gmail()).toEqual(["read", "write"]);
    expect(gmail(`${G}gmail.readonly`)).toEqual(["write"]);
    expect(gmail(`${G}gmail.send`)).toEqual(["read"]);
    expect(gmail(`${G}gmail.modify`)).toEqual([]);
    // A grant that is not known.
    expect(ungrantedClasses("gmail", [])).toEqual([]);
  });

  it("says it for a key whose app has one permission for all it changes", () => {
    expect(ungrantedClasses("pagerduty", ["pagerduty:checked"])).toEqual([
      "write",
    ]);
    expect(ungrantedClasses("navan", ["navan:checked"])).toEqual(["write"]);
    expect(ungrantedClasses("resend", ["resend:checked"])).toEqual(["read"]);
  });

  // Such a grant names only what our tools need. The connection may still
  // write elsewhere (an AWS key allowed only SNS), so nothing is said.
  it.each([
    ["aws", ["AWS IAM Credentials", "aws:checked"]],
    ["twilio", ["twilio:checked", "twilio:read_messages"]],
    ["cloudflare", ["cloudflare:checked", "cloudflare:dns_read"]],
    ["zoom", ["meeting:read:list_meetings"]],
    ["monday", ["boards:read"]],
  ])(
    "%s: does not say it of a grant that may hold more",
    (provider, scopes) => {
      expect(usable(provider, scopes)).not.toEqual([]);
      expect(
        toolsOf(provider, "write").every((tool) =>
          ungrantedTools(provider, scopes).has(tool),
        ),
      ).toBe(true);
      expect(ungrantedClasses(provider, scopes)).toEqual([]);
    },
  );

  // monday makes a workspace with `workspaces:write`, and no tool here is
  // for it: no tool can be used, and the connection still can.
  it("does not say it of an app set up at its provider when no tool here can be used", () => {
    const scopes = ["me:read", "workspaces:write"];
    expect(usable("monday", scopes)).toEqual([]);
    expect(ungrantedClasses("monday", scopes)).toEqual([]);
  });
});

describe("ungrantedTools", () => {
  it("leaves every tool when the grant holds all the app asks for", () => {
    expect(
      ungrantedTools("gmail", [
        ...IDENTITY,
        `${G}gmail.readonly`,
        `${G}gmail.modify`,
        `${G}gmail.send`,
      ]).size,
    ).toBe(0);
  });

  it("concludes nothing from a grant that is not known", () => {
    // A provider that reports no scopes, and a connection read without them.
    expect(ungrantedTools("gmail", []).size).toBe(0);
    expect(ungrantedTools("gmail", null).size).toBe(0);
    expect(ungrantedTools("gmail", undefined).size).toBe(0);
  });

  it("concludes nothing for a key whose app was not asked, or an unknown app", () => {
    // Stripe is never asked. AWS is, and this grant has no mark of it.
    expect(ungrantedTools("stripe", ["anything"]).size).toBe(0);
    expect(ungrantedTools("aws", ["anything"]).size).toBe(0);
    expect(ungrantedTools("nosuchapp", ["anything"]).size).toBe(0);
  });

  describe("Gmail, by the scopes Google documents for each call", () => {
    it("only Send emails: sends, and nothing else", () => {
      expect(usable("gmail", [...IDENTITY, `${G}gmail.send`])).toEqual([
        "send_email",
      ]);
    });

    it("only Read emails: every read, no write", () => {
      expect(usable("gmail", [...IDENTITY, `${G}gmail.readonly`])).toEqual(
        toolsOf("gmail", "read").sort(),
      );
    });

    it("Read and Send: every read, and of the writes only the send", () => {
      expect(
        usable("gmail", [...IDENTITY, `${G}gmail.readonly`, `${G}gmail.send`]),
      ).toEqual([...toolsOf("gmail", "read"), "send_email"].sort());
    });

    it("only Manage emails: everything, though two permissions are missing", () => {
      expect(
        ungrantedTools("gmail", [...IDENTITY, `${G}gmail.modify`]).size,
      ).toBe(0);
    });

    it("nothing but the sign-in itself: no tool", () => {
      expect(usable("gmail", IDENTITY)).toEqual([]);
    });
  });

  describe("the other Google apps, each by its own permissions", () => {
    const all = (provider: string) =>
      [...toolsOf(provider, "read"), ...toolsOf(provider, "write")].sort();

    it("Calendar, only Read calendars: every read, no write", () => {
      expect(
        usable("google-calendar", [...IDENTITY, `${G}calendar.readonly`]),
      ).toEqual(toolsOf("google-calendar", "read").sort());
    });

    it("Calendar, only Manage events: events, but not the calendars themselves", () => {
      expect(
        usable("google-calendar", [...IDENTITY, `${G}calendar.events`]),
      ).toEqual(
        [
          "list_events",
          "get_event",
          ...toolsOf("google-calendar", "write"),
        ].sort(),
      );
    });

    it("Drive, only Read files: every read, no write", () => {
      expect(
        usable("google-drive", [...IDENTITY, `${G}drive.readonly`]),
      ).toEqual(toolsOf("google-drive", "read").sort());
    });

    it("Drive, only Manage app files: everything, on the app's own files", () => {
      expect(
        ungrantedTools("google-drive", [...IDENTITY, `${G}drive.file`]).size,
      ).toBe(0);
    });

    it("Docs, only Read documents: reads, and writes nothing", () => {
      expect(
        usable("google-docs", [...IDENTITY, `${G}drive.readonly`]),
      ).toEqual(toolsOf("google-docs", "read").sort());
    });

    it("Docs, only Edit documents: everything", () => {
      expect(
        ungrantedTools("google-docs", [...IDENTITY, `${G}documents`]).size,
      ).toBe(0);
    });

    it("Chat, only the messages permissions: messages, and nothing of spaces or members", () => {
      expect(
        usable("google-chat", [
          ...IDENTITY,
          `${G}chat.messages`,
          `${G}chat.messages.readonly`,
        ]),
      ).toEqual(
        [
          "list_messages",
          "get_message",
          "create_message",
          "update_message",
          "delete_message",
        ].sort(),
      );
    });

    it("Chat, only the read permissions: every read, no write", () => {
      expect(
        usable("google-chat", [
          ...IDENTITY,
          `${G}chat.spaces.readonly`,
          `${G}chat.messages.readonly`,
          `${G}chat.memberships.readonly`,
        ]),
      ).toEqual(toolsOf("google-chat", "read").sort());
    });

    it("Chat, only Manage spaces: spaces, since the broad permission reads them too", () => {
      expect(usable("google-chat", [...IDENTITY, `${G}chat.spaces`])).toEqual(
        [
          "list_spaces",
          "get_space",
          "create_space",
          "update_space",
          "delete_space",
        ].sort(),
      );
    });

    it("Contacts, only Read contacts: the contacts, not other contacts or the directory", () => {
      expect(
        usable("google-contacts", [...IDENTITY, `${G}contacts.readonly`]),
      ).toEqual(["get_person", "list_connections", "search_contacts"]);
    });

    it("Contacts, only Read directory: the directory and a person, nothing else", () => {
      expect(
        usable("google-contacts", [...IDENTITY, `${G}directory.readonly`]),
      ).toEqual(["get_person", "list_directory", "search_directory"]);
    });

    it("Contacts, only Manage contacts: reads and writes contacts", () => {
      expect(usable("google-contacts", [...IDENTITY, `${G}contacts`])).toEqual(
        [
          "get_person",
          "list_connections",
          "search_contacts",
          ...toolsOf("google-contacts", "write"),
        ].sort(),
      );
    });

    it("YouTube, only View: every read, no write", () => {
      expect(usable("youtube", [...IDENTITY, `${G}youtube.readonly`])).toEqual(
        toolsOf("youtube", "read").sort(),
      );
    });

    it("YouTube, only Manage YouTube: everything but a comment", () => {
      expect(usable("youtube", [...IDENTITY, `${G}youtube`])).toEqual(
        all("youtube").filter((tool) => tool !== "insert_comment"),
      );
    });

    it("YouTube, only Manage comments: everything", () => {
      expect(
        ungrantedTools("youtube", [...IDENTITY, `${G}youtube.force-ssl`]).size,
      ).toBe(0);
    });

    it.each([
      "google-calendar",
      "google-drive",
      "google-docs",
      "google-chat",
      "google-contacts",
      "youtube",
    ])("%s, nothing but the sign-in itself: no tool", (provider) => {
      expect(usable(provider, IDENTITY)).toEqual([]);
    });

    it("a broader scope than the one asked for counts as given", () => {
      // An old grant that holds all of Drive or all of Calendar, where the
      // app now asks for less.
      expect(
        ungrantedTools("google-drive", [...IDENTITY, `${G}drive`]).size,
      ).toBe(0);
      expect(
        ungrantedTools("google-calendar", [...IDENTITY, `${G}calendar`]).size,
      ).toBe(0);
    });

    it("reads a grant stored as one joined entry", () => {
      expect(
        ungrantedTools("google-calendar", [
          `openid ${G}calendar.readonly ${G}calendar.events`,
        ]).size,
      ).toBe(0);
    });
  });

  describe("an app with no list of its own, by what its permissions are for", () => {
    it("no write permission given: the writes are out, the reads stay", () => {
      const out = ungrantedTools("google-sheets", [
        ...IDENTITY,
        `${G}spreadsheets.readonly`,
      ]);
      expect([...out].sort()).toEqual(toolsOf("google-sheets", "write").sort());
    });

    it("a write permission given: nothing is out, since it may read too", () => {
      expect(ungrantedTools("trello", ["write", "account"]).size).toBe(0);
    });

    it("the app's one permission not given: every tool is out", () => {
      const out = ungrantedTools("google-tasks", IDENTITY);
      expect([...out].sort()).toEqual(
        [
          ...toolsOf("google-tasks", "read"),
          ...toolsOf("google-tasks", "write"),
        ].sort(),
      );
    });
  });
});

describe("missingPermissionTools", () => {
  const G = "https://www.googleapis.com/auth/";

  it("says what each missing permission would add, for an app matched tool by tool", () => {
    const missing = missingPermissionTools("gmail", [
      "openid",
      `${G}gmail.readonly`,
    ]);
    expect(missing.map((p) => p.name)).toEqual([
      "Manage emails",
      "Send emails",
    ]);
    expect(missing[1]?.tools).toEqual(["send_email"]);
    // A tool either permission is enough for is under both.
    expect(missing[0]?.tools).toContain("send_email");
    // Every tool it names is one the connection cannot use now.
    const hidden = ungrantedTools("gmail", ["openid", `${G}gmail.readonly`]);
    for (const { tools } of missing)
      for (const tool of tools) expect(hidden.has(tool), tool).toBe(true);
    // And every tool that is hidden is under one of them.
    const named = new Set(missing.flatMap((p) => p.tools));
    expect([...hidden].filter((tool) => !named.has(tool))).toEqual([]);
  });

  it("names every tool when nothing was given", () => {
    const missing = missingPermissionTools("google-calendar", ["openid"]);
    const named = new Set(missing.flatMap((p) => p.tools));
    expect([...named].sort()).toEqual(
      [
        ...toolsOf("google-calendar", "read"),
        ...toolsOf("google-calendar", "write"),
      ].sort(),
    );
  });

  it("attributes no tool for an app matched by class only", () => {
    const missing = missingPermissionTools("google-sheets", ["openid"]);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.every((p) => p.tools.length === 0)).toBe(true);
    // The tools it cannot use are still known as a whole.
    expect(ungrantedTools("google-sheets", ["openid"]).size).toBeGreaterThan(0);
  });

  // A tool whose call needs two permissions at once is added by neither
  // alone, so it is named under both: each is needed for it.
  it("names a tool that needs several permissions under each of them", () => {
    const method = gmail.connectionMethod;
    if (method.type !== "oauth") throw new Error("gmail must be oauth");
    const saved = method.toolScopes;
    const read = `${G}gmail.readonly`;
    const send = `${G}gmail.send`;
    const modify = `${G}gmail.modify`;
    method.toolScopes = {
      read: [read],
      write: [modify],
      tools: { send_email: { all: [[send], [modify]] } },
    };
    try {
      expect(
        ungrantedTools("gmail", ["openid", read, send]).has("send_email"),
      ).toBe(true);
      expect(
        ungrantedTools("gmail", ["openid", read, send, modify]).has(
          "send_email",
        ),
      ).toBe(false);
      const missing = missingPermissionTools("gmail", ["openid", read]);
      expect(missing.map((p) => p.scope)).toEqual([modify, send]);
      for (const { tools } of missing) expect(tools).toContain("send_email");
      // A tool one permission is enough for is not under the other.
      expect(missing[1]?.tools).toEqual(["send_email"]);
    } finally {
      method.toolScopes = saved;
    }
  });

  it("says nothing when nothing is missing or known", () => {
    expect(missingPermissionTools("gmail", [])).toEqual([]);
    expect(missingPermissionTools("gmail", undefined)).toEqual([]);
    expect(missingPermissionTools("aws", ["AWS IAM Credentials"])).toEqual([]);
  });
});

describe("an AWS key, whose permissions are read from AWS", () => {
  const all = [...toolsOf("aws", "read"), ...toolsOf("aws", "write")];

  it("lists every tool when AWS was not asked what the key may do", () => {
    expect(ungrantedTools("aws", ["AWS IAM Credentials"]).size).toBe(0);
    expect(ungrantedTools("aws", []).size).toBe(0);
  });

  it("lists only the tools of the services the key is allowed", () => {
    const hidden = ungrantedTools("aws", [
      "AWS IAM Credentials",
      "aws:checked",
      "aws:s3",
    ]);
    expect(all.filter((tool) => !hidden.has(tool)).sort()).toEqual(
      [
        "s3_delete",
        "s3_list_buckets",
        "s3_read_objects",
        "s3_upload",
        // Any key may ask STS who it is.
        "sts_access",
      ].sort(),
    );
  });

  it("leaves only STS for a key that is allowed no service", () => {
    const hidden = ungrantedTools("aws", [
      "AWS IAM Credentials",
      "aws:checked",
    ]);
    expect(all.filter((tool) => !hidden.has(tool))).toEqual(["sts_access"]);
  });

  it("says which tools each service would add", () => {
    const missing = missingPermissionTools("aws", [
      "AWS IAM Credentials",
      "aws:checked",
      "aws:s3",
    ]);
    expect(missing.find((p) => p.name === "Lambda")?.tools.sort()).toEqual(
      [
        "lambda_delete",
        "lambda_get_function",
        "lambda_invoke",
        "lambda_list_functions",
      ].sort(),
    );
    expect(missing.find((p) => p.name === "SES")?.tools).toEqual(["ses_send"]);
    expect(missing.some((p) => p.name === "S3")).toBe(false);
  });

  it("gives every tool of the app a service", () => {
    const mapped = Object.keys(toolScopesOf("aws")?.tools ?? {}).sort();
    expect(mapped).toEqual([...all].sort());
  });

  it("concludes nothing for the role app, which is not asked", () => {
    expect(
      ungrantedTools("aws-role", ["AWS STS AssumeRole", "aws:checked"]).size,
    ).toBe(0);
  });
});

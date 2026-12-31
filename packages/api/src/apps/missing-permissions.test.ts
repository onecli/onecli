import { describe, expect, it } from "vitest";
import {
  describeScopes,
  lacksScope,
  missingPermissions,
} from "./missing-permissions";
import { setPartialGrantParams, ungrantedClasses } from "./tool-grants";

const G = "https://www.googleapis.com/auth/";
const IDENTITY = ["openid", `${G}userinfo.email`, `${G}userinfo.profile`];
const names = (provider: string, scopes: string[]) =>
  missingPermissions(provider, scopes).map((p) => p.name);
const scopesOf = (provider: string, scopes: string[]) =>
  missingPermissions(provider, scopes).map((p) => p.scope);

describe("missingPermissions", () => {
  it("flags Drive's read permission when only drive.file was granted", () => {
    expect(names("google-drive", [...IDENTITY, `${G}drive.file`])).toEqual([
      "Read files",
    ]);
  });

  it("is empty for a full Drive grant", () => {
    expect(
      names("google-drive", [
        ...IDENTITY,
        `${G}drive.file`,
        `${G}drive.readonly`,
      ]),
    ).toEqual([]);
  });

  // CQL search, page delete and comments each need a scope Confluence didn't
  // always ask for. A connection made before then must be flagged for exactly
  // those, so the dashboard offers a reconnect.
  it("flags the Confluence scopes an older grant lacks", () => {
    const olderGrant = [
      "read:me",
      "offline_access",
      "read:confluence-content.all",
      "write:confluence-content",
      "read:confluence-space.summary",
      "read:page:confluence",
      "read:space:confluence",
      "write:page:confluence",
      "read:content:confluence",
    ];
    const added = [
      "search:confluence",
      "delete:page:confluence",
      "write:comment:confluence",
    ];
    expect(scopesOf("confluence", olderGrant)).toEqual(added);
    expect(scopesOf("confluence", [...olderGrant, ...added])).toEqual([]);
  });

  it("never flags identity scopes", () => {
    expect(
      missingPermissions("google-drive", [
        `${G}drive.file`,
        `${G}drive.readonly`,
      ]),
    ).toEqual([]);
  });

  it("treats an empty grant list as unknown, not as everything missing", () => {
    expect(missingPermissions("google-drive", [])).toEqual([]);
    expect(missingPermissions("google-drive", null)).toEqual([]);
  });

  it("lets a Google scope cover its own .readonly", () => {
    expect(names("google-sheets", [...IDENTITY, `${G}spreadsheets`])).toEqual(
      [],
    );
  });

  it("lets a legacy broad Google grant cover the narrower scopes now requested", () => {
    // Connections made while Calendar and Drive still requested the full scope.
    expect(names("google-calendar", [...IDENTITY, `${G}calendar`])).toEqual([]);
    expect(names("google-drive", [...IDENTITY, `${G}drive`])).toEqual([]);
  });

  it("never lets a Google prefix cover a separate sibling permission", () => {
    // Google lists these as distinct scopes: `contacts` can't read Other
    // contacts, and `youtube` can't post comments (`youtube.force-ssl`).
    expect(
      scopesOf("google-contacts", [
        ...IDENTITY,
        `${G}contacts`,
        `${G}directory.readonly`,
      ]),
    ).toEqual([`${G}contacts.other.readonly`]);
    expect(scopesOf("youtube", [...IDENTITY, `${G}youtube`])).toEqual([
      `${G}youtube.force-ssl`,
    ]);
  });

  it("lets Microsoft ReadWrite cover Read, case-insensitively", () => {
    expect(
      names("microsoft-onenote", [
        "openid",
        "profile",
        "email",
        "offline_access",
        "user.read",
        "notes.readwrite",
        "Notes.Create",
      ]),
    ).toEqual([]);
  });

  it("splits a comma-joined grant stored as one entry", () => {
    expect(
      missingPermissions("google-drive", [`${G}drive.file,${G}drive.readonly`]),
    ).toEqual([]);
  });

  it("lists a scope an app describes twice only once", () => {
    // HubSpot describes `tickets` for both read and write.
    expect(
      scopesOf("hubspot", ["oauth", "crm.objects.contacts.read"]).filter(
        (s) => s === "tickets",
      ),
    ).toEqual(["tickets"]);
  });

  it("returns nothing for unknown and non-OAuth providers", () => {
    expect(missingPermissions("no-such-app", ["x"])).toEqual([]);
    expect(missingPermissions("stripe", ["x"])).toEqual([]);
  });

  // A key is not given permissions when it connects: they are read from
  // AWS, when the key may read them.
  it("flags the AWS services a key is not allowed, once AWS was asked", () => {
    expect(
      names("aws", ["AWS IAM Credentials", "aws:checked", "aws:s3"]),
    ).toEqual([
      "Lambda",
      "EC2",
      "CloudWatch Logs",
      "IAM",
      "DynamoDB",
      "SES",
      "Secrets Manager",
      "CloudFormation",
    ]);
  });

  it("concludes nothing for an AWS key whose permissions were not read", () => {
    // Every connection made before the check, and every key that may not
    // read its own permissions.
    expect(names("aws", ["AWS IAM Credentials"])).toEqual([]);
    // Services without the mark that AWS was asked say nothing.
    expect(names("aws", ["AWS IAM Credentials", "aws:s3"])).toEqual([]);
    expect(names("aws", [])).toEqual([]);
    // The role app is not asked.
    expect(names("aws-role", ["AWS STS AssumeRole", "aws:checked"])).toEqual(
      [],
    );
  });

  it("returns only public, app-defined fields", () => {
    const [first] = missingPermissions("google-drive", [`${G}drive.file`]);
    expect(Object.keys(first ?? {}).sort()).toEqual(
      ["description", "name", "scope"].sort(),
    );
  });
});

describe("describeScopes", () => {
  it("resolves only scopes the app requests and describes", () => {
    expect(
      describeScopes("google-drive", (s) =>
        [`${G}drive.readonly`, "openid", "https://evil.example/scope"].includes(
          s,
        ),
      ).map((p) => p.name),
    ).toEqual(["Read files"]);
  });
});

describe("lacksScope", () => {
  it("answers for one specific scope", () => {
    expect(
      lacksScope("google-drive", [`${G}drive.file`], `${G}drive.readonly`),
    ).toBe(true);
    expect(
      lacksScope("google-drive", [`${G}drive.readonly`], `${G}drive.readonly`),
    ).toBe(false);
  });
});

describe("setPartialGrantParams", () => {
  const params = (
    granted: string[],
    scope: { workspaceId: string } | { orgId: string },
  ) => {
    const p = new URLSearchParams({ status: "success" });
    setPartialGrantParams(p, "google-drive", granted, {
      connectionId: "conn-1",
      scope,
    });
    return Object.fromEntries(p);
  };

  it("names the missing scopes and the connection a retry re-authenticates", () => {
    expect(params([`${G}drive.file`], { workspaceId: "ws-1" })).toEqual({
      status: "success",
      missing: `${G}drive.readonly`,
      connectionId: "conn-1",
      // The vault goes out under the name the connect window reads.
      vaultId: "ws-1",
    });
  });

  it("carries an org connection's org, not a vault", () => {
    expect(params([`${G}drive.file`], { orgId: "org-1" })).toEqual({
      status: "success",
      missing: `${G}drive.readonly`,
      connectionId: "conn-1",
      orgId: "org-1",
    });
  });

  // monday.com's sign-in asks for nothing, so only a permission a tool
  // waits on is reported. What else the grant lacks is named apart, so the
  // page does not show it as allowed.
  it("names what else is not held, for an app whose sign-in asks for nothing", () => {
    const p = new URLSearchParams();
    setPartialGrantParams(p, "monday", ["boards:read"], {
      connectionId: "conn-1",
      scope: { workspaceId: "ws-1" },
    });
    const missing = (p.get("missing") ?? "").split(" ");
    const unheld = (p.get("unheld") ?? "").split(" ");
    expect(missing).not.toContain("boards:read");
    expect(unheld).not.toContain("boards:read");
    expect(unheld.length).toBeGreaterThan(0);
    expect(unheld.filter((scope) => missing.includes(scope))).toEqual([]);
    // Together they are everything the grant lacks.
    expect([...missing, ...unheld].sort()).toEqual(
      missingPermissions("monday", ["boards:read"])
        .map((permission) => permission.scope)
        .sort(),
    );
  });

  // `meeting:read` is Zoom's older name: the app does not describe it, and
  // reading meetings works by it. `account:read` and `workspaces:write` let
  // monday requests through that no tool here is for.
  it.each<[string, string[], string | null]>([
    ["gmail", ["openid"], "1"],
    ["zoom", ["user:read", "meeting:read"], null],
    ["monday", ["boards:read"], null],
    ["monday", ["account:read"], null],
    ["monday", ["me:read", "workspaces:write"], null],
  ])(
    "%s with %j: says so only when nothing can work",
    (provider, granted, said) => {
      const p = new URLSearchParams();
      setPartialGrantParams(p, provider, granted, {
        connectionId: "conn-1",
        scope: { workspaceId: "ws-1" },
      });
      expect(p.get("missing")).not.toBeNull();
      expect(p.get("nothing")).toBe(said);
      expect(ungrantedClasses(provider, granted)).toHaveLength(said ? 2 : 0);
    },
  );

  it("names nothing more where every missing permission is reported", () => {
    expect(
      params([`${G}drive.file`], { workspaceId: "ws-1" }),
    ).not.toHaveProperty("unheld");
  });

  it("adds nothing for a full grant", () => {
    expect(
      params([`${G}drive.file`, `${G}drive.readonly`], { workspaceId: "ws-1" }),
    ).toEqual({ status: "success" });
  });
});

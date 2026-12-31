import { describe, expect, it, vi } from "vitest";
import {
  readVaultLink,
  resolveApproveLink,
  resolveVaultLink,
  vaultLinkQuery,
  type VaultLinkReads,
} from "./vault-link";

const q = (s: string) => new URLSearchParams(s);

/** Reads of a person in two organizations. The vault `v1` is in `o2`, and
 *  holds session `ag1`, service `sv1` and held call `rq1`. */
const reads = (over: Partial<VaultLinkReads> = {}): VaultLinkReads => ({
  me: vi.fn(async () => ({
    organizationIds: ["o1", "o2"],
    activeOrganizationId: "o1",
  })),
  vault: vi.fn(async (vaultId: string, orgId: string) =>
    vaultId === "v1" && orgId === "o2"
      ? { status: 200, id: "v1" }
      : { status: 404 },
  ),
  session: vi.fn(async (id: string) =>
    id === "ag1" ? { id: "ag1", vaultId: "v1" } : null,
  ),
  service: vi.fn(async (id: string) =>
    id === "sv1"
      ? { id: "sv1", vaultId: "v1", app: "gmail" }
      : id === "key1"
        ? { id: "key1", vaultId: "v1", app: null }
        : null,
  ),
  ...over,
});

const open = (query: string, with_: VaultLinkReads = reads()) =>
  resolveVaultLink("v1", readVaultLink(q(query)), with_);

const OVERVIEW = { kind: "go", href: "/o/o2/v/v1" };

// One test per row of the contract's table, "The short link /v/<vaultId>
// and its queries".
describe("the short link's table", () => {
  it("no query: the vault's Overview", async () => {
    expect(await open("")).toEqual(OVERVIEW);
  });

  it("?add=<app id>: the vault's connect page, full page", async () => {
    expect(await open("add=google-calendar")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/connect?add=google-calendar",
    });
  });

  it("?add=<host>: the connect page's key form, the host filled in", async () => {
    expect(await open("add=api.example.com")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/connect?add=api.example.com",
    });
  });

  it("?add=<app or host>&session=<id>: the same connect page, told which session asked", async () => {
    const with_ = reads();
    expect(await open("add=google-calendar&session=ag1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/connect?add=google-calendar&session=ag1",
    });
    expect(await open("add=api.example.com&session=ag1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/connect?add=api.example.com&session=ag1",
    });
    // The page the connect ends on asks about the session, not the link.
    expect(with_.session).not.toHaveBeenCalled();
  });

  it("?add=github&org_access=<org>: GitHub's organization access steps", async () => {
    expect(await open("add=github&org_access=acme-inc")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?add=github&org_access=acme-inc",
    });
  });

  it("?session=<session id>: that session's panel over its vault's list", async () => {
    const with_ = reads();
    expect(await open("session=ag1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/sessions?open=ag1",
    });
    // Asked in the organization that answered for the vault.
    expect(with_.session).toHaveBeenCalledWith("ag1", "o2");
  });

  it("?service=<service id>: that service's panel, on its permissions", async () => {
    const with_ = reads();
    expect(await open("service=sv1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?open=sv1&panel=permissions",
    });
    expect(with_.service).toHaveBeenCalledWith("sv1", "o2");
  });

  it("?reconnect=<service id>: the app's own connect window, signing in again at once", async () => {
    expect(await open("reconnect=sv1")).toEqual({
      kind: "go",
      href: "/app-connect/gmail?connectionId=sv1&vaultId=v1&settingsOrg=o2&start=now",
    });
  });

  it("?reconnect=<key's id>: the key's panel, as a key has no sign-in", async () => {
    expect(await open("reconnect=key1")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?open=key1&reconnect=1",
    });
  });
});

describe("what the short link never tells", () => {
  it.each(["session=nope", "service=nope", "reconnect=nope"])(
    "%s, an id the person cannot see: the Overview",
    async (query) => {
      expect(await open(query)).toEqual(OVERVIEW);
    },
  );

  it("an id of another vault is not this link's: the Overview", async () => {
    const with_ = reads({
      session: vi.fn(async () => ({ id: "ag9", vaultId: "v9" })),
      service: vi.fn(async () => ({ id: "sv9", vaultId: "v9" })),
    });
    expect(await open("session=ag9", with_)).toEqual(OVERVIEW);
    expect(await open("service=sv9", with_)).toEqual(OVERVIEW);
    expect(await open("reconnect=sv9", with_)).toEqual(OVERVIEW);
  });

  it.each([
    "connect=gmail",
    "source=agent&session_name=bot&session_id=ag1",
    "attach=sv1",
    "create=generic&host=api.example.com&path=/v1",
    "tab=people",
    "add=",
    "add=//evil.example",
    "add=https://evil.example/x",
    "add=a b",
    "session=../../auth/login",
    "service=a/b",
  ])(
    "%s, an unknown or malformed query: the Overview, and nothing is read for it",
    async (query) => {
      const with_ = reads();
      expect(await open(query, with_)).toEqual(OVERVIEW);
      expect(with_.session).not.toHaveBeenCalled();
      expect(with_.service).not.toHaveBeenCalled();
    },
  );

  it("keeps org_access for GitHub alone, and only a login's shape", () => {
    expect(readVaultLink(q("add=gmail&org_access=acme"))).toEqual({
      kind: "add_app",
      app: "gmail",
      another: false,
      orgAccess: null,
      session: null,
    });
    expect(readVaultLink(q("add=github&org_access=a/b"))).toEqual({
      kind: "add_app",
      app: "github",
      another: false,
      orgAccess: null,
      session: null,
    });
  });

  it.each(["../../o/o2", "a b", "", "//evil.example", "s".repeat(65)])(
    "a session beside an add that is not an id of ours is dropped (%j), and the connect stays",
    (session) => {
      expect(
        readVaultLink(new URLSearchParams({ add: "gmail", session })),
      ).toEqual({
        kind: "add_app",
        app: "gmail",
        another: false,
        orgAccess: null,
        session: null,
      });
    },
  );

  it("takes the first query of the table when a link carries two", () => {
    expect(readVaultLink(q("service=sv1&session=ag1"))).toEqual({
      kind: "session",
      id: "ag1",
    });
    // Beside an add, a session is not a second ask: it is who asked.
    expect(readVaultLink(q("session=ag1&add=gmail"))).toEqual({
      kind: "add_app",
      app: "gmail",
      another: false,
      orgAccess: null,
      session: "ag1",
    });
  });
});

describe("finding the vault's organization", () => {
  it("asks the active organization first, then the others, one read each", async () => {
    const with_ = reads();
    await open("", with_);
    expect(vi.mocked(with_.vault).mock.calls).toEqual([
      ["v1", "o1"],
      ["v1", "o2"],
    ]);
  });

  it("builds the address from the id the API answered with", async () => {
    const with_ = reads({
      vault: vi.fn(async () => ({ status: 200, id: "canonical" })),
    });
    expect(
      await resolveVaultLink("V1%2F..", { kind: "overview" }, with_),
    ).toEqual({ kind: "go", href: "/o/o1/v/canonical" });
  });

  it("a vault in none of the person's organizations is not found, whatever the query", async () => {
    const with_ = reads({ vault: vi.fn(async () => ({ status: 404 })) });
    expect(await open("session=ag1", with_)).toEqual({ kind: "not_found" });
    expect(await open("", with_)).toEqual({ kind: "not_found" });
    expect(await open("add=github&org_access=acme", with_)).toEqual({
      kind: "not_found",
    });
    expect(with_.session).not.toHaveBeenCalled();
  });

  it("a connect whose vault is not found asks for a vault, saying nothing of it", async () => {
    const with_ = reads({ vault: vi.fn(async () => ({ status: 404 })) });
    expect(await open("add=gmail", with_)).toEqual({
      kind: "pick",
      ask: {
        kind: "add_app",
        app: "gmail",
        another: false,
        orgAccess: null,
        session: null,
      },
    });
    expect(await open("add=api.example.com", with_)).toEqual({
      kind: "pick",
      ask: { kind: "add_host", host: "api.example.com", session: null },
    });
  });

  it("a reconnect never builds a connect window from an app id of the wrong shape", async () => {
    const with_ = reads({
      service: vi.fn(async () => ({
        id: "sv1",
        vaultId: "v1",
        app: "../evil",
      })),
    });
    expect(await open("reconnect=sv1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?open=sv1&reconnect=1",
    });
  });

  it("never asks in an organization that is not the person's", async () => {
    const with_ = reads({
      me: vi.fn(async () => ({
        organizationIds: ["o2"],
        activeOrganizationId: "o-foreign",
      })),
    });
    await open("", with_);
    expect(vi.mocked(with_.vault).mock.calls).toEqual([["v1", "o2"]]);
  });

  it.each([0, 401, 500])(
    "a read that answers %i ends the lookup as not found, with no further read",
    async (status) => {
      const with_ = reads({ vault: vi.fn(async () => ({ status })) });
      expect(await open("", with_)).toEqual({ kind: "not_found" });
      expect(with_.vault).toHaveBeenCalledTimes(1);
    },
  );

  it("a failed /v2/me, a 200 with no id and a read that throws are all not found", async () => {
    expect(await open("", reads({ me: vi.fn(async () => null) }))).toEqual({
      kind: "not_found",
    });
    expect(
      await open("", reads({ vault: vi.fn(async () => ({ status: 200 })) })),
    ).toEqual({ kind: "not_found" });
    expect(
      await open(
        "",
        reads({
          vault: vi.fn(async () => {
            throw new Error("offline");
          }),
        }),
      ),
    ).toEqual({ kind: "not_found" });
  });
});

describe("what an approve link opens", () => {
  it("the vault's organization and the session, as the API answered them", async () => {
    const with_ = reads();
    expect(await resolveApproveLink("v1", "ag1", with_)).toEqual({
      orgId: "o2",
      vaultId: "v1",
      sessionId: "ag1",
      // The session as it was read, for the page to show.
      session: { id: "ag1", vaultId: "v1" },
    });
    // The session is asked for in the organization that holds the vault.
    expect(vi.mocked(with_.session).mock.calls).toEqual([["ag1", "o2"]]);
    expect(with_.service).not.toHaveBeenCalled();
  });

  it("answers the API's ids, never the link's", async () => {
    const with_ = reads({
      vault: vi.fn(async () => ({ status: 200, id: "canonical" })),
      session: vi.fn(async () => ({ id: "ag-real", vaultId: "canonical" })),
    });
    expect(await resolveApproveLink("V1", "AG1", with_)).toEqual({
      orgId: "o1",
      vaultId: "canonical",
      sessionId: "ag-real",
      session: { id: "ag-real", vaultId: "canonical" },
    });
  });

  it("a vault in none of the person's organizations opens nothing, and its session is never asked for", async () => {
    const with_ = reads({ vault: vi.fn(async () => ({ status: 404 })) });
    expect(await resolveApproveLink("v1", "ag1", with_)).toBeNull();
    expect(with_.session).not.toHaveBeenCalled();
  });

  it("a session of another vault, or one that is missing, opens nothing", async () => {
    expect(
      await resolveApproveLink(
        "v1",
        "ag1",
        reads({ session: vi.fn(async () => ({ id: "ag1", vaultId: "v2" })) }),
      ),
    ).toBeNull();
    expect(await resolveApproveLink("v1", "nope", reads())).toBeNull();
  });

  it.each([
    ["../x", "ag1"],
    ["v1", "../../o/o2"],
    ["v1", "a b"],
    ["", "ag1"],
    ["v1", ""],
    ["v".repeat(65), "ag1"],
  ])(
    "an id that is not one of ours is never asked about (%j, %j)",
    async (vaultId, sessionId) => {
      const with_ = reads();
      expect(await resolveApproveLink(vaultId, sessionId, with_)).toBeNull();
      expect(with_.me).not.toHaveBeenCalled();
      expect(with_.vault).not.toHaveBeenCalled();
      expect(with_.session).not.toHaveBeenCalled();
    },
  );

  it("a failed /v2/me and a read that throws open nothing", async () => {
    expect(
      await resolveApproveLink(
        "v1",
        "ag1",
        reads({ me: vi.fn(async () => null) }),
      ),
    ).toBeNull();
    expect(
      await resolveApproveLink(
        "v1",
        "ag1",
        reads({
          session: vi.fn(async () => {
            throw new Error("offline");
          }),
        }),
      ),
    ).toBeNull();
  });
});

describe("vaultLinkQuery", () => {
  it.each([
    ["", ""],
    ["add=gmail&x=1", "add=gmail"],
    ["org_access=acme&add=github", "add=github&org_access=acme"],
    ["add=api.example.com:8443", "add=api.example.com%3A8443"],
    ["session=ag1&add=gmail&x=1", "add=gmail&session=ag1"],
    ["add=api.example.com&session=ag1", "add=api.example.com&session=ag1"],
    ["add=gmail&session=a/b", "add=gmail"],
    ["session=ag1", "session=ag1"],
    ["service=sv1", "service=sv1"],
    ["reconnect=sv1", "reconnect=sv1"],
    // A query no link prints any more is dropped as any other unknown one.
    ["request=rq1&code=secret", ""],
    ["code=secret", ""],
  ])("%s is written back as %s", (from, to) => {
    expect(vaultLinkQuery(readVaultLink(q(from)))).toBe(to);
  });
});

describe("a link for one more account", () => {
  it("says so only for another=1, and keeps it with the session", () => {
    const read = (query: string) => readVaultLink(new URLSearchParams(query));
    const ask = read("add=gmail&another=1&session=ses-1");
    expect(ask).toEqual({
      kind: "add_app",
      app: "gmail",
      another: true,
      orgAccess: null,
      session: "ses-1",
    });
    expect(vaultLinkQuery(ask)).toBe("add=gmail&another=1&session=ses-1");
    expect(read("add=gmail&another=yes")).toMatchObject({ another: false });
    expect(vaultLinkQuery(read("add=gmail"))).toBe("add=gmail");
  });
});

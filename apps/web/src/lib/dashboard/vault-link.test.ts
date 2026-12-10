import { describe, expect, it, vi } from "vitest";
import {
  readVaultLink,
  resolveVaultLink,
  vaultLinkQuery,
  type VaultLinkReads,
} from "./vault-link";

const q = (s: string) => new URLSearchParams(s);

/** Reads of a person in two organizations. The vault `v1` is in `o2`, and
 *  holds session `ag1`, service `sv1` and waiting request `rq1`. */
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
    id === "sv1" ? { id: "sv1", vaultId: "v1" } : null,
  ),
  requestSession: vi.fn(async (id: string) => (id === "rq1" ? "ag1" : null)),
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

  it("?add=<app id>: Add service for that app", async () => {
    expect(await open("add=google-calendar")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?add=google-calendar",
    });
  });

  it("?add=<host>: the custom key form, the host filled in", async () => {
    expect(await open("add=api.example.com")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?add=api.example.com",
    });
  });

  it("?add=github&org_access=<org>: GitHub's organization access steps", async () => {
    expect(await open("add=github&org_access=acme-inc")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services?add=github&org_access=acme-inc",
    });
  });

  it("?session=<session id>: that session's page", async () => {
    const with_ = reads();
    expect(await open("session=ag1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/sessions/ag1",
    });
    // Asked in the organization that answered for the vault.
    expect(with_.session).toHaveBeenCalledWith("ag1", "o2");
  });

  it("?service=<service id>: that service's page, its permissions open", async () => {
    const with_ = reads();
    expect(await open("service=sv1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services/sv1?permissions=1",
    });
    expect(with_.service).toHaveBeenCalledWith("sv1", "o2");
  });

  it("?reconnect=<service id>: that app connection's reconnect", async () => {
    expect(await open("reconnect=sv1")).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/services/sv1?reconnect=1",
    });
  });

  it("?request=<access request id>: that request, on its session's page", async () => {
    const with_ = reads();
    expect(await open("request=rq1", with_)).toEqual({
      kind: "go",
      href: "/o/o2/v/v1/sessions/ag1?request=rq1",
    });
    expect(with_.requestSession).toHaveBeenCalledWith("rq1", "v1", "o2");
  });
});

describe("what the short link never tells", () => {
  it.each(["session=nope", "service=nope", "reconnect=nope", "request=nope"])(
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
      expect(with_.requestSession).not.toHaveBeenCalled();
    },
  );

  it("keeps org_access for GitHub alone, and only a login's shape", () => {
    expect(readVaultLink(q("add=gmail&org_access=acme"))).toEqual({
      kind: "add_app",
      app: "gmail",
      orgAccess: null,
    });
    expect(readVaultLink(q("add=github&org_access=a/b"))).toEqual({
      kind: "add_app",
      app: "github",
      orgAccess: null,
    });
  });

  it("takes the first query of the table when a link carries two", () => {
    expect(readVaultLink(q("service=sv1&session=ag1"))).toEqual({
      kind: "session",
      id: "ag1",
    });
    expect(readVaultLink(q("session=ag1&add=gmail"))).toEqual({
      kind: "add_app",
      app: "gmail",
      orgAccess: null,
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
    expect(with_.session).not.toHaveBeenCalled();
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

describe("vaultLinkQuery", () => {
  it.each([
    ["", ""],
    ["add=gmail&x=1", "add=gmail"],
    ["org_access=acme&add=github", "add=github&org_access=acme"],
    ["add=api.example.com:8443", "add=api.example.com%3A8443"],
    ["session=ag1", "session=ag1"],
    ["service=sv1", "service=sv1"],
    ["reconnect=sv1", "reconnect=sv1"],
    ["request=rq1&code=secret", "request=rq1"],
    ["code=secret", ""],
  ])("%s is written back as %s", (from, to) => {
    expect(vaultLinkQuery(readVaultLink(q(from)))).toBe(to);
  });
});

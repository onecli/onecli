import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
vi.mock("@onecli/db", () => ({
  db: { appConnection: { findFirst: (...a: unknown[]) => findFirst(...a) } },
}));
vi.mock("../lib/logger", () => ({
  logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { connectionAccountHint, signInAccount } from "./connection-account";

const VAULT = { workspaceId: "ws-1" };
const AT = { ...VAULT, organizationId: "org-1" };

beforeEach(() => {
  findFirst.mockReset();
});

describe("connectionAccountHint", () => {
  it("gives the email of the caller's own connection of that app", async () => {
    findFirst.mockResolvedValue({ metadata: { email: "sam@acme.com" } });
    await expect(connectionAccountHint(VAULT, "gmail", "conn-1")).resolves.toBe(
      "sam@acme.com",
    );
    // Only a live connection of this app, in this vault.
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: "conn-1",
        provider: "gmail",
        deletedAt: null,
        workspaceId: "ws-1",
      },
      select: { metadata: true },
    });
  });

  it("reads the address a Google app records as the username", async () => {
    findFirst.mockResolvedValue({
      metadata: { username: "sam@acme.com", name: "Dana Cohen" },
    });
    await expect(connectionAccountHint(VAULT, "gmail", "conn-1")).resolves.toBe(
      "sam@acme.com",
    );
  });

  it("looks an organization's connection up in the organization only", async () => {
    findFirst.mockResolvedValue({ metadata: { email: "sam@acme.com" } });
    await connectionAccountHint({ organizationId: "org-1" }, "gmail", "c-1");
    expect(findFirst.mock.calls[0]![0].where).toEqual({
      id: "c-1",
      provider: "gmail",
      deletedAt: null,
      organizationId: "org-1",
      scope: "organization",
    });
  });

  it("does not look anything up for a new connection", async () => {
    await expect(
      connectionAccountHint(VAULT, "gmail", undefined),
    ).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("gives nothing when the connection is not the caller's", async () => {
    findFirst.mockResolvedValue(null);
    await expect(
      connectionAccountHint(VAULT, "gmail", "someone-elses"),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["no metadata", null],
    ["a username that is not an address", { username: "sam" }],
    ["a name only", { name: "Dana Cohen" }],
    ["an email that is not a string", { email: 7 }],
    [
      "something that is not one address",
      { email: "sam@acme.com&prompt=none" },
    ],
    ["text with a space", { email: "sam @acme.com" }],
    ["a list", ["sam@acme.com"]],
  ])("gives nothing for %s", async (_name, metadata) => {
    findFirst.mockResolvedValue({ metadata });
    await expect(
      connectionAccountHint(VAULT, "gmail", "conn-1"),
    ).resolves.toBeUndefined();
  });

  it("never stops a sign-in when the lookup fails", async () => {
    findFirst.mockRejectedValue(new Error("database is down"));
    await expect(
      connectionAccountHint(VAULT, "gmail", "conn-1"),
    ).resolves.toBeUndefined();
  });
});

describe("signInAccount", () => {
  it("lets the person choose when the vault has an account of the app", async () => {
    findFirst.mockResolvedValue({ id: "conn-1" });
    await expect(signInAccount(AT, "gmail", undefined)).resolves.toEqual({
      chooseAccount: true,
    });
  });

  it("names the account of one being signed in again, and asks no choice", async () => {
    findFirst.mockResolvedValue({ metadata: { email: "sam@acme.com" } });
    await expect(signInAccount(AT, "gmail", "conn-1")).resolves.toEqual({
      accountHint: "sam@acme.com",
    });
  });

  it("says nothing for a first account, and when the lookup fails", async () => {
    findFirst.mockResolvedValue(null);
    await expect(signInAccount(AT, "gmail", undefined)).resolves.toEqual({});
    findFirst.mockRejectedValue(new Error("down"));
    await expect(signInAccount(AT, "gmail", undefined)).resolves.toEqual({});
  });
});

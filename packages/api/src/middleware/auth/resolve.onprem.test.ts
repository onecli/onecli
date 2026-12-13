import { describe, expect, it, vi } from "vitest";

// The SELF-HOST resolution arm. The fallback is a build answer, so the file
// installs the public build's answers before the code under test loads.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../../testing/build-capabilities");
  installTestCapabilities(false);
});

const calls = vi.hoisted(() => ({ workspaceFindFirst: 0 }));

vi.mock("@onecli/db", () => ({
  db: {
    organizationMember: {
      findFirst: async () => ({ organizationId: "org-first" }),
    },
    workspace: {
      findFirst: async () => {
        calls.workspaceFindFirst += 1;
        return { id: "ws-default", organizationId: "org-first" };
      },
      findUnique: async () => null,
    },
    user: { findUnique: async () => ({ organizationMemberships: [] }) },
  },
}));

import { resolveWorkspaceId } from "./resolve";
import {
  forgetBuildCapabilities,
  installBuildCapabilities,
  PUBLIC_CAPABILITIES,
  restoreBuildCapabilities,
} from "../../lib/build-capabilities";

const req = (headers: Record<string, string>) =>
  new Request("http://local/v1/org/channels", { headers });

describe("resolveWorkspaceId (onprem)", () => {
  it("an EXPLICIT org scope skips the default-workspace fallback", async () => {
    // Without this, a multi-org self-host user's org-scoped calls (every
    // /org/<id> page, and the Slack finish-install bind) silently resolve to
    // their FIRST-joined org's workspace — the header they sent is ignored.
    const before = calls.workspaceFindFirst;
    const resolved = await resolveWorkspaceId(
      req({ "x-organization-id": "org-second" }),
      "u1",
    );
    expect(resolved).toBeNull();
    expect(calls.workspaceFindFirst).toBe(before);
  });

  it("a header-less local flow keeps the default-workspace fallback", async () => {
    const resolved = await resolveWorkspaceId(req({}), "u1");
    expect(resolved).toBe("ws-default");
  });

  // The fallback is a build answer. Without it (the hosted behaviour) a
  // header-less call resolves no workspace and never queries for one.
  it("no fallback when the build's answer says so", async () => {
    const saved = forgetBuildCapabilities();
    try {
      installBuildCapabilities({
        ...PUBLIC_CAPABILITIES,
        defaultWorkspaceFallback: false,
      });
      const before = calls.workspaceFindFirst;
      expect(await resolveWorkspaceId(req({}), "u1")).toBeNull();
      expect(calls.workspaceFindFirst).toBe(before);
    } finally {
      restoreBuildCapabilities(saved);
    }
  });
});

// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Approval, V2ApprovalDecision } from "@/lib/api/v2-approvals";
import { queryKeysFor } from "@/lib/api/keys";
import { setupClient, staleAfter } from "@/test/stale-after";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const KEYS = queryKeysFor({}).v2;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  decide:
    vi.fn<
      (
        approval: Pick<V2Approval, "id" | "vaultId">,
        decision: V2ApprovalDecision,
      ) => Promise<unknown>
    >(),
}));
vi.mock("@/lib/api/v2-approvals", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-approvals")>()),
  ...api,
}));

const { useDecideV2Approval } = await import("./use-v2-approvals");

afterEach(() => {
  api.decide.mockReset();
});

const decide = async (decision: V2ApprovalDecision, fails = false) => {
  if (fails) api.decide.mockRejectedValue(new Error("no"));
  else api.decide.mockResolvedValue(undefined);
  const { client, wrapper } = setupClient();
  const { result } = renderHook(() => useDecideV2Approval(), { wrapper });
  return staleAfter(client, KEYS, () =>
    result.current.mutateAsync({
      approval: { id: "a1", vaultId: "v1" },
      decision,
    }),
  );
};

describe("answering a held call: what it makes stale", () => {
  it("Approve and Deny: what waits and the activity", async () => {
    expect(await decide("approve")).toEqual(["activity", "approvals"]);
    expect(await decide("deny")).toEqual(["activity", "approvals"]);
  });

  // It also changes a service's permission, and a list's rows count the
  // tools by level.
  it("Always allow: the permissions and the services too", async () => {
    expect(await decide("always_allow")).toEqual([
      "activity",
      "approvals",
      "permissions",
      "services",
    ]);
  });

  it("a refusal reads what waits again all the same", async () => {
    expect(await decide("approve", true)).toEqual(["activity", "approvals"]);
  });
});

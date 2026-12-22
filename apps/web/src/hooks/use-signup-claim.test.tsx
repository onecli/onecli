// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ClaimChoice,
  ClaimProof,
  ClaimedSignup,
  SignupClaim,
} from "@/lib/api/v2-signups";

const api = vi.hoisted(() => ({
  lookUp: vi.fn<(claimToken: string) => Promise<SignupClaim>>(),
  verify: vi.fn<(code: string) => Promise<SignupClaim>>(),
  claim:
    vi.fn<
      (
        id: string,
        proof: ClaimProof,
        choice: ClaimChoice,
        organizationId: string,
      ) => Promise<ClaimedSignup>
    >(),
}));
vi.mock("@/lib/api/v2-signups", () => api);

const { useClaimSignup, useSignupLookup, useVerifySignup } =
  await import("./use-signup-claim");

const TOKEN = `oc_claim_${"a".repeat(43)}`;

const SIGNUP: SignupClaim = {
  id: "su1",
  status: "unclaimed",
  name: "build-box",
  kind: "claude",
  useOnly: false,
  computer: "agent",
  createdAt: "2026-12-15T10:00:00.000Z",
  expiresAt: "2026-12-22T10:00:00.000Z",
  code: "KTRM-DQWX",
  email: null,
  services: [],
  claimedAt: null,
  claimedBy: null,
};

const CLAIMED: ClaimedSignup = {
  id: "su1",
  status: "claimed",
  organizationId: "org-1",
  vaultId: "v1",
  claimedAs: "machine",
  identity: { id: "m1", kind: "machine", name: "build-box" },
  manages: false,
  replaceKey: false,
  services: [],
};

const setup = () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** Every key the cache holds, queries and mutations, as one string. */
const everyKey = (client: QueryClient) =>
  JSON.stringify([
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.options.mutationKey),
  ]);

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

describe("the reads of the claim page", () => {
  it("looks nothing up without a link's token", () => {
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSignupLookup(null), { wrapper });
    expect(result.current.fetchStatus).toBe("idle");
    expect(client.isFetching()).toBe(0);
    expect(api.lookUp).not.toHaveBeenCalled();
  });

  it("looks the link up once, and keeps its token out of every key", async () => {
    api.lookUp.mockResolvedValue(SIGNUP);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSignupLookup(TOKEN), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(SIGNUP));
    expect(api.lookUp.mock.calls).toEqual([[TOKEN]]);
    expect(everyKey(client)).not.toContain("oc_claim_");
    // The API counts a read as the link being opened: focus asks no more.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.lookUp).toHaveBeenCalledTimes(1);
  });

  it("looks a typed code up, which the API counts", async () => {
    api.verify.mockResolvedValue(SIGNUP);
    const { wrapper } = setup();
    const { result } = renderHook(() => useVerifySignup(), { wrapper });
    await act(() => result.current.mutateAsync("KTRM-DQWX"));
    expect(api.verify.mock.calls).toEqual([["KTRM-DQWX"]]);
  });
});

describe("the claim", () => {
  it("claims in the organization picked, with the proof and the choices", async () => {
    api.claim.mockResolvedValue(CLAIMED);
    const { wrapper } = setup();
    const { result } = renderHook(() => useClaimSignup(), { wrapper });
    await act(() =>
      result.current.mutateAsync({
        id: "su1",
        proof: { claimToken: TOKEN },
        choice: { as: "machine", vault: { id: "v1" }, name: "build-box" },
        organizationId: "org-1",
      }),
    );
    expect(api.claim.mock.calls).toEqual([
      [
        "su1",
        { claimToken: TOKEN },
        { as: "machine", vault: { id: "v1" }, name: "build-box" },
        "org-1",
      ],
    ]);
  });

  it("makes that organization's answers stale, and the person's devices", async () => {
    api.claim.mockResolvedValue(CLAIMED);
    const { client, wrapper } = setup();
    // What the vault's Services page and the Account page hold.
    const requested = ["v2", "org-1", "services", "list", "requested", "v1"];
    const devices = ["v2", "default", "devices", "list"];
    const elsewhere = ["v2", "org-2", "services", "list", "v9"];
    for (const key of [requested, devices, elsewhere])
      client.setQueryData(key, []);
    const { result } = renderHook(() => useClaimSignup(), { wrapper });
    await act(() =>
      result.current.mutateAsync({
        id: "su1",
        proof: { code: "KTRM-DQWX" },
        choice: { as: "device", vault: { id: "v1" }, manage: false },
        organizationId: "org-1",
      }),
    );
    const stale = (key: string[]) => client.getQueryState(key)?.isInvalidated;
    expect(stale(requested)).toBe(true);
    expect(stale(devices)).toBe(true);
    expect(stale(elsewhere)).toBe(false);
  });

  it("forgets the call with its proof once the page lets go of it", async () => {
    api.claim.mockResolvedValue(CLAIMED);
    const { client, wrapper } = setup();
    const { result, unmount } = renderHook(() => useClaimSignup(), {
      wrapper,
    });
    await act(() =>
      result.current.mutateAsync({
        id: "su1",
        proof: { claimToken: TOKEN },
        choice: { as: "machine", vault: { id: "v1" }, name: "build-box" },
        organizationId: "org-1",
      }),
    );
    unmount();
    await waitFor(() =>
      expect(client.getMutationCache().getAll()).toHaveLength(0),
    );
  });
});

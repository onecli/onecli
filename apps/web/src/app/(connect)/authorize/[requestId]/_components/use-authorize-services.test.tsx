// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_SERVICES_MAX } from "@/lib/api/v2-agent-sessions";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { PickableService } from "@/lib/screens/sessions/session-service-words";
import type { usePickableServices } from "@/lib/screens/sessions/use-pickable-services";

/**
 * What the page that approves a chat app ticks to start, against the most a
 * session takes. The vault's own services and the shared ones are each read
 * up to that many, so only the two together can pass it: every one ticked
 * must still be a start the API takes.
 */

const lists = vi.hoisted(() => ({
  truncated: false,
  pickable: vi.fn<typeof usePickableServices>(),
}));

vi.mock("@/hooks/use-services", () => ({
  useEveryVaultService: () => ({
    data: { services: [], truncated: lists.truncated },
  }),
}));
vi.mock("@/hooks/use-vault-pick", () => ({
  useCatalogApps: () => ({ data: [] }),
}));
vi.mock("@/lib/screens/sessions/use-pickable-services", () => ({
  usePickableServices: lists.pickable,
}));

const { useAuthorizeServices } = await import("./use-authorize-services");

const PLACE = { organizationId: "o1", vaultId: "v1" };

const own = (count: number): PickableService[] =>
  Array.from({ length: count }, (_, i) => aService({ id: `own-${i}` }));
const shared = (count: number, usable = true): PickableService[] =>
  Array.from({ length: count }, (_, i) => ({
    ...aService({ id: `shared-${i}` }),
    shared: { usable },
  }));

/** What the two lists read as, from now on. */
const listed = (
  services: PickableService[] | undefined,
  { sharedFailed = false, sharedComplete = true } = {},
) => lists.pickable.mockReturnValue({ services, sharedFailed, sharedComplete });

const read = (...what: Parameters<typeof listed>) => {
  listed(...what);
  return renderHook(() => useAuthorizeServices(PLACE)).result.current;
};

beforeEach(() => {
  lists.truncated = false;
  lists.pickable.mockReset();
});

describe("useAuthorizeServices", () => {
  it("ticks every service when the two lists together are within the most a session takes", () => {
    const gives = read([...own(SESSION_SERVICES_MAX - 1), ...shared(1)]);
    expect(gives.services).toHaveLength(SESSION_SERVICES_MAX);
    expect(gives.selected.size).toBe(SESSION_SERVICES_MAX);
    expect(gives.cut).toBe(false);
  });

  it("cuts the two lists together at the most a session takes, the vault's own first, and says so", () => {
    const gives = read([...own(SESSION_SERVICES_MAX), ...shared(1)]);
    expect(gives.services).toHaveLength(SESSION_SERVICES_MAX);
    expect(gives.selected.size).toBe(SESSION_SERVICES_MAX);
    expect(gives.selected.has("shared-0")).toBe(false);
    expect(gives.cut).toBe(true);
  });

  it("does not tick a shared one a session cannot be given", () => {
    const gives = read([...own(2), ...shared(1, false)]);
    expect([...gives.selected]).toEqual(["own-0", "own-1"]);
    expect(gives.cut).toBe(false);
  });

  it("says the list is cut when the vault holds more of its own than were read", () => {
    lists.truncated = true;
    expect(read(own(SESSION_SERVICES_MAX)).cut).toBe(true);
  });

  it("says the list is cut when the shared ones were not read to their end", () => {
    expect(read(own(3), { sharedComplete: false }).cut).toBe(true);
  });

  it("does not call a list cut because the shared ones could not be read: the card says that itself", () => {
    const gives = read(own(3), { sharedFailed: true, sharedComplete: false });
    expect(gives.cut).toBe(false);
    expect(gives.sharedFailed).toBe(true);
  });

  it("knows nothing until both lists are read", () => {
    const gives = read(undefined, { sharedComplete: false });
    expect(gives.services).toBeUndefined();
    expect(gives.selected.size).toBe(0);
    expect(gives.cut).toBe(false);
  });

  it("drops a tick whose service has left the list since", () => {
    listed(own(3));
    const hook = renderHook(() => useAuthorizeServices(PLACE));
    act(() => hook.result.current.choose(new Set(["own-0", "own-2"])));
    expect([...hook.result.current.selected]).toEqual(["own-0", "own-2"]);
    listed(own(2));
    hook.rerender();
    expect([...hook.result.current.selected]).toEqual(["own-0"]);
  });

  it("drops a tick a new service pushed past the cut, so no more are approved than are listed", () => {
    const before = [...own(SESSION_SERVICES_MAX - 1), ...shared(1)];
    listed(before);
    const hook = renderHook(() => useAuthorizeServices(PLACE));
    act(() =>
      hook.result.current.choose(new Set(before.map((service) => service.id))),
    );
    expect(hook.result.current.selected.size).toBe(SESSION_SERVICES_MAX);
    listed([...own(SESSION_SERVICES_MAX), ...shared(1)]);
    hook.rerender();
    expect(hook.result.current.selected.has("shared-0")).toBe(false);
    expect(hook.result.current.selected.size).toBe(SESSION_SERVICES_MAX - 1);
  });
});

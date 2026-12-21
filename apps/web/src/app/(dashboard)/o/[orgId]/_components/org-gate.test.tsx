// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";

const getMe = vi.hoisted(() => vi.fn<() => Promise<Me>>());
vi.mock("@/lib/api/me", () => ({ get: getMe }));

const { OrgGate } = await import("./org-gate");
const { V2ApiError } = await import("@/lib/api/v2-client");

const ME: Me = {
  user: {
    id: "u1",
    email: "a@example.com",
    name: "A",
    signsInWithEmail: false,
  },
  organizations: [
    { id: "o1", name: "One", slug: "one", role: "owner", logoUrl: null },
  ],
  activeOrganizationId: "o1",
};

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Refused.",
    details: [],
    requestId: "req-7",
  });

const show = (orgId: string) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OrgGate orgId={orgId}>
        <p>the screen</p>
      </OrgGate>
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  getMe.mockReset();
});

describe("OrgGate", () => {
  // The screen draws while /v2/me is on its way, so its own skeleton shows
  // and its reads start at once. A stranger's screen then turns to Not found.
  it("draws the screen while /v2/me is on its way", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("o1");
    expect(screen.getByText("the screen")).toBeDefined();
  });

  it("swaps the screen it drew for not found once /v2/me says it is not theirs", async () => {
    let answer: (me: Me) => void = () => {};
    getMe.mockReturnValue(new Promise<Me>((resolve) => (answer = resolve)));
    show("o2");
    expect(screen.getByText("the screen")).toBeDefined();
    answer(ME);
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeDefined();
    expect(screen.queryByText("the screen")).toBeNull();
  });

  it("draws the screen for a member of the URL's organization", async () => {
    getMe.mockResolvedValue(ME);
    show("o1");
    expect(await screen.findByText("the screen")).toBeDefined();
  });

  it("draws the screen with the hosted answer, which names no active organization", async () => {
    // The shell asks /v2/me with no scope. Hosted, no organization is
    // resolved for such a call, so the answer's active one is null and the
    // list alone decides.
    getMe.mockResolvedValue({ ...ME, activeOrganizationId: null });
    show("o1");
    expect(await screen.findByText("the screen")).toBeDefined();
  });

  it("shows not found for an organization the person is not in", async () => {
    getMe.mockResolvedValue(ME);
    show("o2");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeDefined();
    expect(screen.queryByText("the screen")).toBeNull();
  });

  it.each([403, 404])(
    "shows the same not found when the API answers %i",
    async (status) => {
      getMe.mockRejectedValue(refusal(status));
      show("o1");
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeDefined();
      expect(screen.queryByText("the screen")).toBeNull();
      expect(screen.queryByText("req-7")).toBeNull();
    },
  );

  it("shows an error with the request id and retries in place", async () => {
    getMe.mockRejectedValueOnce(refusal(500));
    show("o1");
    expect(await screen.findByText("Could not load this page")).toBeDefined();
    expect(screen.getByText("req-7")).toBeDefined();
    expect(screen.queryByText("the screen")).toBeNull();

    getMe.mockResolvedValue(ME);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("the screen")).toBeDefined();
    expect(getMe).toHaveBeenCalledTimes(2);
  });
});

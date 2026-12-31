// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppLinkConnect } from "./app-link-connect";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/connect",
}));
vi.mock("./link-connect-step", () => ({
  linkConnectStep: () => ({
    kind: "already",
    app: {
      id: "gmail",
      name: "Gmail",
      icon: "/icons/gmail.svg",
      darkIcon: null,
      available: true,
    },
    vault: { id: "v1", name: "Engineering" },
    services: [{ id: "s1", account: "sam@acme.example", nothing: null }],
  }),
}));
vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "http://api.test",
  apiFetch: async () => new Response("{}", { status: 404 }),
  getAuthToken: async () => null,
}));

describe("a connect link for an app the vault has", () => {
  it.each([null, "ag1"])(
    "has the same title and names the account (session: %s)",
    async (sessionId) => {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <AppLinkConnect
            orgId="o1"
            vaultId="v1"
            appId="gmail"
            another={false}
            sessionId={sessionId}
          />
        </QueryClientProvider>,
      );
      expect(
        screen.getByRole("heading", { name: "Gmail is already connected" }),
      ).toBeInTheDocument();
      expect(screen.getByText("sam@acme.example")).toBeVisible();
      expect(screen.getByText("Gmail is already in Engineering.")).toHaveClass(
        "sr-only",
      );
      expect(await screen.findByText(/You can close this tab/)).toBeVisible();
    },
  );
});

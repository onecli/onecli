// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpServerFlow } from "./mcp-server-flow";

vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "https://api.test",
  apiFetch: vi.fn(),
  getAuthToken: vi.fn(async () => null),
}));

beforeEach(() => vi.clearAllMocks());

const app = { id: "remote-mcp", name: "MCP server", icon: "/icons/mcp.svg" };

const renderFlow = (vaultId: string | undefined = "v1") =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <McpServerFlow app={app} vaultId={vaultId} />
    </QueryClientProvider>,
  );

const refusal = (status: number, message: string) =>
  new Response(
    JSON.stringify({
      error: { code: "unprocessable", message, details: [], requestId: "r" },
    }),
    { status, headers: { "content-type": "application/json" } },
  );

const submitUrl = async (url: string) => {
  await userEvent.type(screen.getByLabelText("Server URL"), url);
  await userEvent.click(
    screen.getByRole("button", { name: "Continue to sign in" }),
  );
};

describe("connecting an MCP server", () => {
  it("gives the form back after a refusal, so the URL can be corrected", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(refusal(422, "This server could not be reached."))
      .mockRejectedValueOnce(new TypeError("network"));
    renderFlow();

    await submitUrl("https://mcp.example.com/mcp");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This server could not be reached.",
    );
    // Not stuck on "Finding the sign-in": both fields and the button work.
    const input = screen.getByLabelText("Server URL");
    const button = screen.getByRole("button", { name: "Continue to sign in" });
    expect(input).toBeEnabled();
    expect(button).toBeEnabled();
    expect(apiFetch).toHaveBeenCalledWith(
      "/v2/vaults/v1/mcp-servers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ url: "https://mcp.example.com/mcp" }),
      }),
    );

    // A second try is sent, and a call that never arrived frees it too.
    await userEvent.click(button);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Something went wrong. Try again.",
    );
    expect(
      screen.getByRole("button", { name: "Continue to sign in" }),
    ).toBeEnabled();
  });

  it("asks for a vault before anything is sent", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    render(
      <QueryClientProvider client={new QueryClient()}>
        <McpServerFlow app={app} />
      </QueryClientProvider>,
    );
    await submitUrl("https://mcp.example.com/mcp");
    expect(screen.getByRole("alert")).toHaveTextContent("Open a vault");
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

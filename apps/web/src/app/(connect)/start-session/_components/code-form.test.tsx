// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRequest } from "@/lib/api/v2-agent-session-requests";

// The network is the only stand-in: the client reads the real response,
// its `Retry-After` header too.
const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { CodeForm } = await import("./code-form");
const { NO_SUCH_CODE } = await import("./start-session-words");

const TOO_MANY = "Too many wrong codes. Wait 2 minutes, then try again.";

const refused = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
) =>
  new Response(
    JSON.stringify({
      error: { code, message, details: [], requestId: "req-1" },
    }),
    { status, headers },
  );

const onFound =
  vi.fn<(request: AgentSessionRequest, userCode: string) => void>();

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CodeForm organizationId="org-1" onFound={onFound} />
    </QueryClientProvider>,
  );

const typeCode = (code: string) =>
  fireEvent.change(screen.getByLabelText("Code"), { target: { value: code } });

/** Presses Continue and lets the call, and what it sets, settle. */
const press = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await act(() => vi.advanceTimersByTimeAsync(0));
};

const pass = (seconds: number) =>
  act(() => vi.advanceTimersByTimeAsync(seconds * 1000));

const go = () => screen.getByRole("button", { name: "Continue" });

beforeEach(() => {
  vi.useFakeTimers();
  apiFetch.mockReset();
  onFound.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the code form, after too many wrong codes", () => {
  // The header says 120 seconds, not the 15 minutes the form waits when
  // the API names no wait: only the header can make this pass.
  it("turns Continue off for the wait the response's Retry-After names, then on again", async () => {
    apiFetch.mockResolvedValue(
      refused(429, "rate_limited", TOO_MANY, { "Retry-After": "120" }),
    );
    show();
    typeCode("BBBB-BBBB");
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(TOO_MANY);
    expect(go()).toBeDisabled();

    await pass(119);
    expect(go()).toBeDisabled();
    await pass(1);
    expect(go()).toBeEnabled();
  });

  it("asks nothing while it is locked, even on Enter", async () => {
    apiFetch.mockResolvedValue(
      refused(429, "rate_limited", TOO_MANY, { "Retry-After": "120" }),
    );
    show();
    typeCode("BBBB-BBBB");
    await press();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const form = screen.getByLabelText("Code").closest("form");
    if (!form) throw new Error("no form");
    fireEvent.submit(form);
    await pass(1);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("waits 15 minutes when the response names no wait", async () => {
    apiFetch.mockResolvedValue(refused(429, "rate_limited", TOO_MANY));
    show();
    typeCode("BBBB-BBBB");
    await press();
    await pass(15 * 60 - 1);
    expect(go()).toBeDisabled();
    await pass(1);
    expect(go()).toBeEnabled();
  });

  it("a wrong code alone locks nothing", async () => {
    apiFetch.mockResolvedValue(refused(404, "not_found", "the api's words"));
    show();
    typeCode("BBBB-BBBB");
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(NO_SUCH_CODE);
    expect(go()).toBeEnabled();
    expect(onFound).not.toHaveBeenCalled();
  });

  it("sends the trimmed code in the body, for the organization picked", async () => {
    apiFetch.mockResolvedValue(
      new Response(JSON.stringify({ id: "sr1" }), { status: 200 }),
    );
    show();
    typeCode("  BBBB-BBBB ");
    await press();
    const [path, init] = apiFetch.mock.calls[0] ?? [];
    expect(path).toBe("/v2/agent-session-requests/verify");
    expect(JSON.parse(String(init?.body))).toEqual({ userCode: "BBBB-BBBB" });
    expect(new Headers(init?.headers).get("X-Organization-Id")).toBe("org-1");
    expect(onFound).toHaveBeenCalledWith({ id: "sr1" }, "BBBB-BBBB");
  });
});

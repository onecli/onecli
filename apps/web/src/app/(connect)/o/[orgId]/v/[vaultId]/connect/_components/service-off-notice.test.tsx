// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";

const api = vi.hoisted(() => ({
  setEnabled: vi.fn<(id: string, enabled: boolean) => Promise<Service>>(),
}));
vi.mock("@/lib/api/v2-services", async (actual) => ({
  ...(await actual<typeof import("@/lib/api/v2-services")>()),
  ...api,
}));

const { ServiceOffNotice } = await import("./service-off-notice");

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServiceOffNotice appName="Gmail" vaultName="Home" serviceId="s1" />
    </QueryClientProvider>,
  );

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

afterEach(() => api.setEnabled.mockReset());

describe("a turned off app on a connect link", () => {
  it("one button turns it on, and says so while it works", async () => {
    let done: (service: Service) => void = () => {};
    api.setEnabled.mockReturnValue(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    show();
    expect(
      screen.getByText("Gmail is in Home, but turned off.", { exact: false }),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Turn on Gmail" }),
    );
    expect(api.setEnabled).toHaveBeenCalledWith("s1", true);
    expect(screen.getByRole("button", { name: "Turning on…" })).toBeDisabled();
    done(aService({ id: "s1", kind: "app", app: "gmail" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Turn on Gmail" }),
      ).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [404, "Gmail is no longer in Home."],
    [503, "It could not be turned on. Try again."],
  ])("a %i says why, in one line", async (status, line) => {
    api.setEnabled.mockRejectedValue(refusal(status));
    show();
    await userEvent.click(
      screen.getByRole("button", { name: "Turn on Gmail" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(line);
  });
});

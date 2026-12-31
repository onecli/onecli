// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "@/lib/api/v2-apps";
import { SessionServiceIcons, serviceLabel } from "./session-service-icons";

const pushUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/shallow-url", () => ({ pushUrl }));
afterEach(() => pushUrl.mockClear());

const HREF = "/o/o1/v/v1/sessions?open=s1&panel=services";

const service = (n: number) => ({
  id: `svc${n}`,
  kind: "api_key" as const,
  name: `Key ${n}`,
  app: null,
  shared: false,
});

describe("a session row's services", () => {
  it("says so in words when the session has none", () => {
    render(<SessionServiceIcons services={[]} apps={undefined} href={HREF} />);
    expect(screen.getByText("No services")).toBeInTheDocument();
  });

  it("names every service for a screen reader, and each icon on hover", async () => {
    render(
      <SessionServiceIcons
        services={[service(1), service(2)]}
        apps={[]}
        href={HREF}
      />,
    );
    expect(
      screen.getByText("2 services: API key: Key 1, API key: Key 2"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).toBeNull();
    const icons = document.querySelectorAll("[data-slot='tooltip-trigger']");
    expect(icons).toHaveLength(2);
    await userEvent.hover(icons[1]!);
    expect(
      (await screen.findAllByText("API key: Key 2", { selector: "div, span" }))
        .length,
    ).toBeGreaterThan(0);
  });

  it("shows three icons and counts the rest once there are more than four", () => {
    render(
      <SessionServiceIcons
        services={[1, 2, 3, 4, 5, 6].map(service)}
        apps={[]}
        href={HREF}
      />,
    );
    expect(
      document.querySelectorAll("[data-slot='tooltip-trigger']"),
    ).toHaveLength(4);
    expect(screen.getByText("+3")).toBeInTheDocument();
  });

  it("names the rest with their providers on the count's hover", async () => {
    render(
      <SessionServiceIcons
        services={[1, 2, 3, 4, 5].map(service)}
        apps={[]}
        href={HREF}
      />,
    );
    await userEvent.hover(screen.getByText("+2"));
    const rest = (await screen.findAllByRole("list"))[0]!;
    expect(
      [...rest.querySelectorAll("li")].map((line) => line.textContent),
    ).toEqual(["API key: Key 4", "API key: Key 5"]);
  });
});

describe("a session row's services as a link", () => {
  const name = "2 services: API key: Key 1, API key: Key 2";

  it("is one link to the session's Services tab, named by its services", () => {
    render(
      <SessionServiceIcons
        services={[service(1), service(2)]}
        apps={[]}
        href={HREF}
      />,
    );
    expect(screen.getByRole("link", { name })).toHaveAttribute("href", HREF);
  });

  it("is reached by the keyboard", async () => {
    render(
      <SessionServiceIcons
        services={[service(1), service(2)]}
        apps={[]}
        href={HREF}
      />,
    );
    await userEvent.tab();
    expect(screen.getByRole("link", { name })).toHaveFocus();
  });

  it("opens the panel in place where the list has it over itself", () => {
    render(
      <SessionServiceIcons
        services={[service(1), service(2)]}
        apps={[]}
        href={HREF}
        inPlace
      />,
    );
    fireEvent.click(screen.getByRole("link", { name }), { button: 0 });
    expect(pushUrl).toHaveBeenCalledWith(HREF);
  });

  it("goes to another page as a page link elsewhere", () => {
    render(
      <SessionServiceIcons
        services={[service(1), service(2)]}
        apps={[]}
        href={HREF}
      />,
    );
    fireEvent.click(screen.getByRole("link", { name }), { button: 0 });
    expect(pushUrl).not.toHaveBeenCalled();
  });
});

describe("a service's name on hover", () => {
  const apps = [{ id: "gmail", name: "Gmail" }] as App[];
  const of = (
    kind: "app" | "api_key" | "llm_key",
    app: string | null,
    name: string,
  ) => ({ id: "svc", kind, name, app, shared: false });

  it("puts the provider before the account", () => {
    expect(serviceLabel(of("app", "gmail", "ada@example.com"), apps)).toBe(
      "Gmail: ada@example.com",
    );
    expect(serviceLabel(of("llm_key", "anthropic", "Team key"), apps)).toBe(
      "Anthropic: Team key",
    );
    expect(serviceLabel(of("api_key", null, "Test key"), apps)).toBe(
      "API key: Test key",
    );
  });

  it("says the kind for a provider it does not know", () => {
    expect(serviceLabel(of("app", "gmail", "me@x.io"), undefined)).toBe(
      "Connected app: me@x.io",
    );
    expect(serviceLabel(of("llm_key", "other", "Key"), apps)).toBe(
      "LLM key: Key",
    );
  });

  it("says a service named as its provider once", () => {
    expect(serviceLabel(of("app", "gmail", "gmail"), apps)).toBe("gmail");
  });
});

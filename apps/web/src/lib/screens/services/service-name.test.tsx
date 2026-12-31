// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Service } from "@/lib/api/v2-services";
import { ServiceName } from "./service-name";

afterEach(cleanup);

const service: Pick<Service, "kind" | "app" | "name" | "state"> = {
  kind: "api_key",
  app: null,
  name: "Echo test",
  state: "ready",
};

describe("ServiceName", () => {
  it("opens the service from its name, says its kind under it, and adds no words", () => {
    render(<ServiceName service={service} href="/services/1" />);

    const link = screen.getByRole("link", { name: "Echo test" });
    expect(link.getAttribute("href")).toBe("/services/1");
    expect(screen.getByText("API key")).toBeVisible();
    expect(screen.queryByText("See details")).toBeNull();
  });

  it("is plain text where the name opens no page", () => {
    render(<ServiceName service={service} />);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Echo test")).toBeVisible();
  });

  it("marks a key read from a secret manager, on its kind's line", () => {
    render(
      <ServiceName
        service={{
          ...service,
          source: {
            provider: "onepassword",
            ref: "op://Engineering/OpenAI/credential",
            label: null,
          },
        }}
      />,
    );

    const mark = screen.getByRole("img", { name: "From 1Password" });
    expect(screen.getByText("API key")).toContainElement(mark);
  });

  it("shows no mark for a value kept here", () => {
    render(<ServiceName service={{ ...service, source: null }} />);

    expect(screen.queryByRole("img", { name: /^From / })).toBeNull();
  });
});

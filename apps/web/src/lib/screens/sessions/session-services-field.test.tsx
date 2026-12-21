// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { aService } from "@/lib/screens/services/service-fixtures";
import { SessionServicesField } from "./session-services-field";

// A long list: it has a search and a count.
const SERVICES = Array.from({ length: 9 }, (_, i) =>
  aService({ id: `k${String(i)}`, name: `Key ${String(i)}` }),
);

describe("the count of a long services list", () => {
  it("counts what is ticked in a long list", () => {
    render(
      <SessionServicesField
        services={SERVICES}
        selected={new Set(["k0", "k1"])}
        onChange={vi.fn()}
        serviceHref={() => "/x"}
      />,
    );
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });

  it("says nothing of the count in a short list", () => {
    render(
      <SessionServicesField
        services={SERVICES.slice(0, 3)}
        selected={new Set(["k0"])}
        onChange={vi.fn()}
        serviceHref={() => "/x"}
      />,
    );
    expect(screen.queryByText(/selected/)).toBeNull();
  });
});

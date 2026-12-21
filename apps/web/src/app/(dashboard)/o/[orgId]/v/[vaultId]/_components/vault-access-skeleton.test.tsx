// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VaultUsersActionSkeleton } from "@private/vault-share";
import { AccessPeopleSkeleton } from "@/lib/screens/access/access-people-skeleton";
import { VaultAccessSkeleton } from "./vault-access-skeleton";

describe("VaultAccessSkeleton", () => {
  it("draws the Users tab's own wait: its action where the build has one, then the people's rows", () => {
    const { container } = render(<VaultAccessSkeleton />);
    const action = render(<VaultUsersActionSkeleton />).container.innerHTML;
    const add = container.querySelector("[data-button-skeleton]");
    expect(add?.outerHTML ?? "").toBe(action);
    const people = render(<AccessPeopleSkeleton />).container;
    expect(container.querySelector("ul")?.outerHTML).toBe(
      people.querySelector("ul")?.outerHTML,
    );
  });
});

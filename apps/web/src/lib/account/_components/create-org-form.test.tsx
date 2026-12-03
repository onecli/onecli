// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";

const me = vi.hoisted((): { data: Me | undefined } => ({ data: undefined }));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "Alex Kim", email: "alex@example.com" },
  }),
}));
vi.mock("@/hooks/use-me", () => ({ useMe: () => me }));
vi.mock("@/hooks/use-org-general", () => ({
  useCreateOrg: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { CreateOrgForm } from "./create-org-form";

const saved = (name: string): Me => ({
  user: { id: "u1", email: "alex@example.com", name, signsInWithEmail: false },
  organizations: [],
  activeOrganizationId: null,
});

beforeEach(() => {
  me.data = undefined;
});
afterEach(cleanup);

describe("CreateOrgForm: the suggested name", () => {
  it("follows the name the person saved once /v2/me answers", () => {
    const { rerender } = render(<CreateOrgForm />);
    expect(screen.getByLabelText("Name")).toHaveValue("Alex Kim's Org");
    me.data = saved("Sam Lee");
    rerender(<CreateOrgForm />);
    expect(screen.getByLabelText("Name")).toHaveValue("Sam Lee's Org");
  });

  it("keeps what the person typed", async () => {
    const { rerender } = render(<CreateOrgForm />);
    const input = screen.getByLabelText("Name");
    await userEvent.clear(input);
    await userEvent.type(input, "Acme");
    me.data = saved("Sam Lee");
    rerender(<CreateOrgForm />);
    expect(screen.getByLabelText("Name")).toHaveValue("Acme");
  });
});

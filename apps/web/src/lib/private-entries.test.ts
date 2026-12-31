import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as vaultSharedServices from "@private/vault-shared-services";
import * as llmSignIn from "@private/llm-sign-in";
import * as orgLeave from "@private/org-leave";
import * as vaultSharedServicesFallback from "../private-fallback/vault-shared-services";
import * as llmSignInFallback from "../private-fallback/llm-sign-in";
import * as orgLeaveFallback from "../private-fallback/org-leave";

// The `@private/*` alias picks the private folder when the build has one and
// the fallback otherwise. This pins it for client components, in both
// builds: with private code the real components load, in the open-source
// build the stand-ins do, and they render nothing.
const hasPrivate = existsSync(path.resolve(import.meta.dirname, "../private"));

const same = (a: unknown, b: unknown) => a === b;

describe("@private client entries", () => {
  it("resolve to the private folder when it is there, else the fallback", () => {
    expect(
      same(
        vaultSharedServices.VaultSharedServices,
        vaultSharedServicesFallback.VaultSharedServices,
      ),
    ).toBe(!hasPrivate);
    expect(same(llmSignIn.LlmSignInRow, llmSignInFallback.LlmSignInRow)).toBe(
      !hasPrivate,
    );
    expect(same(orgLeave.LeaveOrgCard, orgLeaveFallback.LeaveOrgCard)).toBe(
      !hasPrivate,
    );
  });

  it("the stand-ins render nothing", () => {
    // A vault on the public build has nothing shared with it.
    expect(
      vaultSharedServicesFallback.VaultSharedServices({
        vault: { id: "v1", name: "Engineering" },
      }),
    ).toBeNull();
    // A provider on the public build offers its API key only.
    expect(
      llmSignInFallback.LlmSignInRow({
        provider: "openai",
        label: "ChatGPT subscription",
        planUrl: "https://chatgpt.com/pricing",
        vault: { id: "v1", name: "Engineering", color: "navy" },
        onAdded: () => undefined,
        onBusy: () => undefined,
      }),
    ).toBeNull();
    // A self-hosted person owns their only organization: nothing to leave.
    expect(
      orgLeaveFallback.LeaveOrgCard({
        orgId: "o1",
        orgName: "Acme",
        isOwner: true,
      }),
    ).toBeNull();
  });
});

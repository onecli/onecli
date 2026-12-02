import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as sharing from "@private/sharing";
import * as scoping from "@private/scoping";
import * as vaultSharedItems from "@private/vault-shared-items";
import * as llmSignIn from "@private/llm-sign-in";
import * as sharingFallback from "../private-fallback/sharing";
import * as scopingFallback from "../private-fallback/scoping";
import * as vaultSharedItemsFallback from "../private-fallback/vault-shared-items";
import * as llmSignInFallback from "../private-fallback/llm-sign-in";

// The `@private/*` alias picks the private folder when the build has one and
// the fallback otherwise. This pins it for client components, in both
// builds: with private code the real components load, in the open-source
// build the stand-ins do, and they render nothing.
const hasPrivate = existsSync(path.resolve(import.meta.dirname, "../private"));

const same = (a: unknown, b: unknown) => a === b;

describe("@private client entries", () => {
  it("resolve to the private folder when it is there, else the fallback", () => {
    expect(same(sharing.InviteIcon, sharingFallback.InviteIcon)).toBe(
      !hasPrivate,
    );
    expect(
      same(sharing.WorkspaceShareCard, sharingFallback.WorkspaceShareCard),
    ).toBe(!hasPrivate);
    expect(same(scoping.ScopeFields, scopingFallback.ScopeFields)).toBe(
      !hasPrivate,
    );
    expect(
      same(
        vaultSharedItems.VaultSharedItems,
        vaultSharedItemsFallback.VaultSharedItems,
      ),
    ).toBe(!hasPrivate);
    expect(same(llmSignIn.LlmSignInRow, llmSignInFallback.LlmSignInRow)).toBe(
      !hasPrivate,
    );
  });

  it("the stand-ins render nothing", () => {
    for (const slot of [
      sharingFallback.WorkspaceShareCard,
      sharingFallback.WorkspaceShareDialog,
      scopingFallback.ScopeFields,
    ])
      expect(slot({})).toBeNull();
    // A vault on the public build has nothing shared with it.
    expect(
      vaultSharedItemsFallback.VaultSharedItems({
        vault: { id: "v1", name: "Engineering" },
      }),
    ).toBeNull();
    // A provider on the public build offers its API key only.
    expect(
      llmSignInFallback.LlmSignInRow({
        provider: "openai",
        label: "ChatGPT subscription",
        planUrl: "https://chatgpt.com/pricing",
        vault: { id: "v1", name: "Engineering", personal: false },
        onAdded: () => undefined,
        onBusy: () => undefined,
      }),
    ).toBeNull();
  });
});

import type { Metadata } from "next";
import { describe, expect, it, vi } from "vitest";
import {
  APPROVE_PREVIEW,
  AUTHORIZE_PREVIEW,
  CLAIM_PREVIEW,
  CLI_SIGN_IN_PREVIEW,
  FORGOT_PASSWORD_PREVIEW,
  JOIN_PREVIEW,
  RESET_PASSWORD_PREVIEW,
} from "@/lib/link-previews";
import { SITE_TITLE } from "@/lib/site-metadata";

// The join page draws the members piece: the open-source build's stand-in
// is enough for its metadata.
vi.mock(
  "@private/sharing-server",
  () => import("@/private-fallback/sharing-server"),
);

/**
 * The card each page a person is sent gives a chat app: the page's own
 * `metadata` or `generateMetadata`, as Next reads it (the root layout adds
 * the image, `lib/site-metadata.test.ts`). A page that drops its words
 * falls back to the site's, and its link draws the wrong card.
 */

/** What a chat app's card takes from a page's metadata. */
const cardOf = (metadata: Metadata) => ({
  title: metadata.title,
  description: metadata.description,
});

const params = <T>(value: T) => ({ params: Promise.resolve(value) });
const query = (value: Record<string, string>) => ({
  searchParams: Promise.resolve(value),
});

describe("the card of each page a person is sent", () => {
  it.each([
    ["/claim", () => import("./claim/page"), CLAIM_PREVIEW],
    [
      "/approve/<vault>/<session>",
      () => import("./(connect)/approve/[vaultId]/[sessionId]/page"),
      APPROVE_PREVIEW,
    ],
    [
      "/authorize/<request>",
      () => import("./(connect)/authorize/[requestId]/page"),
      AUTHORIZE_PREVIEW,
    ],
    ["/auth/cli", () => import("./auth/cli/page"), CLI_SIGN_IN_PREVIEW],
    ["/join", () => import("./join/page"), JOIN_PREVIEW],
    [
      "/auth/reset-password",
      () => import("./auth/reset-password/page"),
      RESET_PASSWORD_PREVIEW,
    ],
    [
      "/auth/forgot-password",
      () => import("./auth/forgot-password/page"),
      FORGOT_PASSWORD_PREVIEW,
    ],
  ])("%s", async (_link, load, preview) => {
    expect(cardOf((await load()).metadata)).toEqual(preview);
  });

  it("/v/<vault> reads what its query asks", async () => {
    const page = await import("./(connect)/v/[vaultId]/page");
    const card = async (asks: Record<string, string>) =>
      cardOf(await page.generateMetadata(query(asks)));
    expect(await card({ add: "gmail" })).toEqual({
      title: "Connect Gmail",
      description:
        "Your agent asked to use Gmail. Connect it here, and it never sees your keys.",
    });
    expect((await card({ reconnect: "c1" })).title).toBe(
      "Reconnect an account",
    );
    expect((await card({})).title).toBe("Open your vault");
  });

  it("the vault's full-page connect names the app", async () => {
    const page = await import("./(connect)/o/[orgId]/v/[vaultId]/connect/page");
    expect((await page.generateMetadata(query({ add: "gmail" }))).title).toBe(
      "Connect Gmail",
    );
  });

  it("an app's connect window names the app", async () => {
    const page = await import("./(connect)/app-connect/[provider]/page");
    const title = async (provider: string) =>
      (await page.generateMetadata(params({ provider }))).title;
    expect(await title("gmail")).toBe("Connect Gmail");
    expect(await title("nope")).toBe("Connect an app");
  });

  it("the plain address names the product", async () => {
    expect((await import("./page")).metadata.title).toEqual({
      absolute: SITE_TITLE,
    });
  });

  it("an app's settings page names the app", async () => {
    const page =
      await import("./(dashboard)/o/[orgId]/settings/(tabs)/apps/[provider]/page");
    const title = async (provider: string) =>
      (await page.generateMetadata(params({ orgId: "o1", provider }))).title;
    expect(await title("gmail")).toBe("Gmail settings");
    expect(await title("nope")).toBe("App settings");
  });
});

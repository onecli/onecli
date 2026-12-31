import { describe, expect, it } from "vitest";
import { PAGE_TITLE } from "@/app/(connect)/approve/[vaultId]/[sessionId]/_components/approve-words";
import { readVaultLink } from "@/lib/dashboard/vault-link";
import {
  APPROVE_PREVIEW,
  CLAIM_PREVIEW,
  CLI_SIGN_IN_PREVIEW,
  FORGOT_PASSWORD_PREVIEW,
  JOIN_PREVIEW,
  RESET_PASSWORD_PREVIEW,
  appConnectPreview,
  vaultConnectMetadata,
  vaultLinkMetadata,
  vaultLinkPreview,
  type LinkPreview,
  type PageQuery,
} from "./link-previews";

/** A query string as Next hands it to `generateMetadata`. */
const queryOf = (search: string): PageQuery => {
  const query: PageQuery = {};
  for (const [key, value] of new URLSearchParams(search)) {
    const had = query[key];
    query[key] = had === undefined ? value : [had, value].flat();
  }
  return query;
};

const previewOf = (search: string): LinkPreview =>
  vaultLinkPreview(readVaultLink(new URLSearchParams(search)));

describe("the short link's card", () => {
  // Every query the gateway, the API and the CLI print (`links.rs`,
  // `dashboard-url.ts`), and what the person is asked to do there.
  it.each([
    ["?add=gmail", "Connect Gmail"],
    ["?add=github", "Connect GitHub"],
    ["?add=resend", "Connect Resend"],
    ["?add=api.internal.example", "Add a key"],
    ["?add=github&org_access=acme", "GitHub organization access"],
    ["?session=sess_1", "Review your agent's session"],
    ["?service=svc_1", "Review a service"],
    ["?reconnect=conn_1", "Reconnect an account"],
    ["", "Open your vault"],
  ])("%s reads %s", (search, title) => {
    expect(vaultLinkMetadata(queryOf(search)).title).toBe(title);
  });

  it("says what the agent asked for in the app's own name", () => {
    expect(previewOf("?add=gmail").description).toBe(
      "Your agent asked to use Gmail. Connect it here, and it never sees your keys.",
    );
  });

  it("reads a key twice as the browser does: its first value", () => {
    expect(vaultLinkMetadata(queryOf("?add=gmail&add=github")).title).toBe(
      "Connect Gmail",
    );
  });

  // A link is anyone's to write. What it carries never reaches the card:
  // only an id the app catalogue has, as the catalogue names it.
  it.each([
    [
      "an app id the catalogue does not have",
      "?add=your-account-is-locked",
      "Connect an app",
    ],
    ["a host", "?add=verify-your-account.example.com", "Add a key"],
    [
      "a GitHub organization",
      "?add=github&org_access=call-support-now",
      "GitHub organization access",
    ],
    [
      "a session id",
      "?session=Pay-now-to-keep-access",
      "Review your agent's session",
    ],
    ["a service id", "?service=Pay-now-to-keep-access", "Review a service"],
    [
      "an account id",
      "?reconnect=Pay-now-to-keep-access",
      "Reconnect an account",
    ],
    [
      "words that read as nothing",
      "?add=Your%20vault%20is%20locked",
      "Open your vault",
    ],
    ["an unknown key", "?note=Your%20vault%20is%20locked", "Open your vault"],
  ])("never repeats %s", (_what, search, title) => {
    const preview = previewOf(search);
    expect(preview.title).toBe(title);
    const card = `${preview.title} ${preview.description}`.toLowerCase();
    for (const [, value] of new URLSearchParams(search)) {
      if (value === "github") continue;
      expect(card).not.toContain(value.toLowerCase());
    }
  });
});

describe("the vault's full-page connect", () => {
  it.each([
    ["?add=gmail", "Connect Gmail"],
    ["?add=api.internal.example", "Add a key"],
    // The page shows only a connect: anything else is the general one.
    ["?session=sess_1", "Connect an app"],
    ["", "Connect an app"],
  ])("%s reads %s", (search, title) => {
    expect(vaultConnectMetadata(queryOf(search)).title).toBe(title);
  });
});

describe("every card", () => {
  const all: [string, LinkPreview][] = [
    ["claim", CLAIM_PREVIEW],
    ["approve", APPROVE_PREVIEW],
    ["CLI sign-in", CLI_SIGN_IN_PREVIEW],
    ["join", JOIN_PREVIEW],
    ["reset password", RESET_PASSWORD_PREVIEW],
    ["forgot password", FORGOT_PASSWORD_PREVIEW],
    ["app connect", appConnectPreview("Gmail")],
    ["app connect, unknown app", appConnectPreview(null)],
    ...[
      "?add=gmail",
      "?add=nope",
      "?add=api.internal.example",
      "?add=github&org_access=acme",
      "?session=s",
      "?service=s",
      "?reconnect=s",
      "",
    ].map((search): [string, LinkPreview] => [
      `/v/${search}`,
      previewOf(search),
    ]),
  ];

  // A chat app shows the title on a line or two and two lines of the
  // description: the step comes first and fits.
  it.each(all)("%s fits a chat app's card", (_link, { title, description }) => {
    expect(title.length).toBeLessThanOrEqual(30);
    expect(description.length).toBeLessThanOrEqual(100);
    expect(description).toMatch(/\.$/);
    for (const words of [title, description]) {
      expect(words).not.toMatch(/[—;]/);
      expect(words).toBe(words.trim());
    }
  });

  it("names the approve page as its tab does", () => {
    expect(APPROVE_PREVIEW.title).toBe(PAGE_TITLE);
  });
});

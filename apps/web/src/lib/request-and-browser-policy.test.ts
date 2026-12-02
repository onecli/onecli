import { describe, expect, it } from "vitest";
import * as requestPolicy from "@/private-fallback/request-policy";
import * as browserAuth from "@/private-fallback/browser-auth";
import * as requestApp from "@/private-fallback/request-app";
import * as guideLinks from "@/private-fallback/guide-links";
import * as scopeEditorSeam from "@/private-fallback/scope-editor";

// The public build's answers are exactly today's self-host behaviour: no
// nonce CSP, the local sign-in pages (setup errors reported, form posts
// forwarded), cookie auth, and the page's runtime addresses. A weaker answer
// (say, bearer auth with no token) would break every self-host call; a
// stronger one (a CSP) would change self-host behaviour unreviewed.
describe("public stand-ins: today's self-host behaviour", () => {
  it("request policy: no nonce CSP, local sign-in pages", () => {
    expect(requestPolicy.perRequestCsp()).toBe(false);
    expect(requestPolicy.localSignInPages()).toBe(true);
  });

  it("browser auth: the session cookie and runtime addresses", () => {
    expect(browserAuth.bearerAuth).toBe(false);
    expect(browserAuth.pinnedOrigins).toBe(false);
  });

  it("app requests: the issue form link, no in-app dialog", () => {
    expect(requestApp.inAppRequests()).toBe(false);
  });

  it("guide links: the self-hosted section, and the managed shortcut", () => {
    expect(guideLinks.selfHostedGuides()).toBe(true);
    expect(guideLinks.managedShortcut()).toBe(true);
  });

  it("scope editor: not offered, the locked hint shows", () => {
    expect(scopeEditorSeam.scopeEditor()).toBe(false);
  });
});

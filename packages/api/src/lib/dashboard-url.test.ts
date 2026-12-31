import { afterEach, describe, expect, it } from "vitest";

import {
  addServiceUrl,
  approvePageUrl,
  dashboardUrl,
  vaultShortUrl,
} from "./dashboard-url";

describe("dashboardUrl", () => {
  const orig = {
    APP_URL: process.env.APP_URL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  };
  afterEach(() => {
    for (const key of ["APP_URL", "NEXT_PUBLIC_APP_URL"] as const) {
      if (orig[key] === undefined) delete process.env[key];
      else process.env[key] = orig[key];
    }
  });

  const unconfigured = () => {
    delete process.env.APP_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  };

  it("prefers a configured APP_URL over the caller's fallback origin", () => {
    process.env.APP_URL = "https://onecli.example.com";
    delete process.env.NEXT_PUBLIC_APP_URL;
    expect(dashboardUrl("/connections", "https://api.example")).toBe(
      "https://onecli.example.com/connections",
    );
  });

  // The bug this change fixes: an unconfigured self-hosted instance used to
  // hand out localhost links even though it knew the caller's real origin.
  it("uses the fallback origin when APP_URL is unconfigured", () => {
    unconfigured();
    expect(dashboardUrl("/connections", "https://box.example")).toBe(
      "https://box.example/connections",
    );
  });

  it("falls back to the legacy default when there is no request in scope", () => {
    unconfigured();
    expect(dashboardUrl("/connections")).toBe(
      "http://localhost:10254/connections",
    );
  });

  it("a vault's link is the short one, with no organization and no /w/", () => {
    unconfigured();
    expect(vaultShortUrl("v1", "", "https://box.example")).toBe(
      "https://box.example/v/v1",
    );
    expect(vaultShortUrl("v1", "?request=r1", "https://box.example")).toBe(
      "https://box.example/v/v1?request=r1",
    );
  });

  it("the link to add an app is /v/<vaultId>?add=<app>, exactly", () => {
    unconfigured();
    expect(addServiceUrl("v1", "github", "https://box.example")).toBe(
      "https://box.example/v/v1?add=github",
    );
    process.env.APP_URL = "https://onecli.example.com";
    expect(addServiceUrl("v1", "google-drive", "https://box.example")).toBe(
      "https://onecli.example.com/v/v1?add=google-drive",
    );
    // An id is one path segment and one query value, whatever it holds.
    expect(addServiceUrl("a/b", "x&y", "https://box.example")).toBe(
      "https://onecli.example.com/v/a%2Fb?add=x%26y",
    );
  });

  // The page of its own where a person answers a session's held calls.
  // Never the caller's address: an agent shows this link to its person.
  it("the approve page is /approve/<vaultId>/<sessionId>, on the dashboard's own address", () => {
    unconfigured();
    expect(approvePageUrl("v1", "ses-1")).toBe(
      "http://localhost:10254/approve/v1/ses-1",
    );
    process.env.APP_URL = "https://onecli.example.com";
    expect(approvePageUrl("v1", "ses-1")).toBe(
      "https://onecli.example.com/approve/v1/ses-1",
    );
    // Each id is one path segment, whatever it holds.
    expect(approvePageUrl("a/b", "x&y")).toBe(
      "https://onecli.example.com/approve/a%2Fb/x%26y",
    );
  });
});

/**
 * The claim link, fetched by a program (proxy.ts). An agent that fetches
 * the link it was given reads one line of markdown saying the link is its
 * person's. A browser, and Next's own fetches of the page, get the page.
 */

import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

const request = (
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) =>
  new NextRequest(`http://localhost:10254${path}`, {
    method,
    headers: { host: "localhost:10254", ...headers },
  });

const BROWSER = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

const isMarkdown = (response: Response) =>
  (response.headers.get("content-type") ?? "").startsWith("text/markdown");

describe("the claim link, fetched by a program", () => {
  it.each([
    ["curl", { accept: "*/*" }],
    ["a fetch that names no type", {}],
    ["a fetch for markdown", { accept: "text/markdown" }],
    ["a fetch for JSON", { accept: "application/json" }],
  ])("answers %s in markdown, written to the agent", async (_who, headers) => {
    const response = proxy(request("/claim", headers));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(await response.text()).toBe(
      "This link is for your person. Give it to them, then run `onecli status`.\n",
    );
  });

  // One address, two answers: a cache between must keep neither.
  it("is never kept by a cache", () => {
    const response = proxy(request("/claim", { accept: "*/*" }));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("Accept, User-Agent");
  });

  it("answers a HEAD the same way", () => {
    expect(isMarkdown(proxy(request("/claim", {}, "HEAD")))).toBe(true);
  });

  it("gives a browser the page", () => {
    expect(isMarkdown(proxy(request("/claim", BROWSER)))).toBe(false);
  });

  // A navigation inside the dashboard (back from sign-in) and a prefetch
  // ask for the page's payload, not for HTML.
  it("gives Next's own fetch of the page the page", () => {
    expect(
      isMarkdown(
        proxy(request("/claim?_rsc=abc", { accept: "*/*", rsc: "1" })),
      ),
    ).toBe(false);
  });

  it("leaves every other page alone", () => {
    for (const path of ["/", "/claims", "/claim/x"]) {
      expect(isMarkdown(proxy(request(path, { accept: "*/*" }))), path).toBe(
        false,
      );
    }
  });

  it("leaves a write to the address alone", () => {
    expect(
      isMarkdown(proxy(request("/claim", { accept: "*/*" }, "POST"))),
    ).toBe(false);
  });

  // The link an agent sends its person, drawn as a card in the chat. These
  // fetchers ask for no HTML, and would otherwise draw no card at all.
  it.each([
    ["WhatsApp on iOS", "WhatsApp/2.23.18.78 i"],
    ["WhatsApp on Android", "WhatsApp/2.22.20.72 A"],
    [
      "Facebook and Messenger",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    ],
    [
      "iMessage",
      "Mozilla/5.0 (compatible) facebookexternalhit/1.1 Facebot Twitterbot/1.0",
    ],
    ["Slack", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"],
    ["X", "Twitterbot/1.0"],
    [
      "LinkedIn",
      "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
    ],
    ["Telegram", "TelegramBot (like TwitterBot)"],
    [
      "Discord",
      "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    ],
    [
      "Teams",
      "Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5",
    ],
  ])("gives %s's link preview the page", (_who, userAgent) => {
    expect(
      isMarkdown(
        proxy(request("/claim", { accept: "*/*", "user-agent": userAgent })),
      ),
    ).toBe(false);
  });

  it.each([
    ["curl", "curl/8.7.1"],
    ["Python", "python-requests/2.32.3"],
    ["Node", "node"],
    ["Go", "Go-http-client/2.0"],
    ["the CLI", "onecli/3.0.0"],
  ])("still answers %s in markdown", (_who, userAgent) => {
    expect(
      isMarkdown(
        proxy(request("/claim", { accept: "*/*", "user-agent": userAgent })),
      ),
    ).toBe(true);
  });
});

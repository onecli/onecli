import { afterEach, describe, expect, it, vi } from "vitest";
import { llmKeyLabel } from "./llm-key-label";

/**
 * A new LLM key's default name asks Anthropic, with the key, at Anthropic
 * only, and never fails: a key it learns nothing of keeps the kind alone.
 */

const PROFILE = "https://api.anthropic.com/api/oauth/profile";
const ORGANIZATION = "https://api.anthropic.com/v1/organizations/me";

const calls: Array<{ url: string; init: RequestInit }> = [];

const answering = (answers: Record<string, () => Response>) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const answer = answers[String(url)];
      return answer ? answer() : new Response("{}", { status: 404 });
    }),
  );

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

const jwt = (payload: Record<string, unknown>) =>
  [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
    "sig",
  ].join(".");

afterEach(() => {
  vi.unstubAllGlobals();
  calls.length = 0;
});

describe("llmKeyLabel", () => {
  it("reads a subscription's email from its profile, with its own token", async () => {
    answering({ [PROFILE]: json({ account: { email: "ada@example.test" } }) });
    expect(await llmKeyLabel("anthropic", " sk-ant-oat01-planted\n")).toBe(
      "ada@example.test",
    );
    expect(calls).toHaveLength(1);
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer sk-ant-oat01-planted");
    expect(headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("reads an API key's organization name, with the key", async () => {
    answering({ [ORGANIZATION]: json({ id: "o", type: "x", name: "Acme" }) });
    expect(await llmKeyLabel("anthropic", "sk-ant-api03-planted")).toBe("Acme");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("x-api-key")).toBe("sk-ant-api03-planted");
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("is null, and never throws, when Anthropic says nothing usable", async () => {
    for (const answer of [
      json({ error: { type: "permission_error" } }, 403),
      json({ account: {} }),
      () => new Response("not json", { status: 200 }),
    ]) {
      answering({ [PROFILE]: answer });
      expect(await llmKeyLabel("anthropic", "sk-ant-oat01-planted")).toBeNull();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    expect(await llmKeyLabel("anthropic", "sk-ant-api03-planted")).toBeNull();
  });

  it("sends nothing for a value Anthropic would not take", async () => {
    answering({});
    expect(await llmKeyLabel("anthropic", "planted")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reads a ChatGPT sign-in's email from its id token, asking nobody", async () => {
    answering({});
    const authJson = JSON.stringify({
      tokens: {
        id_token: jwt({ email: "ada@example.test" }),
        access_token: "planted",
        refresh_token: "planted",
      },
    });
    expect(await llmKeyLabel("openai", authJson)).toBe("ada@example.test");
    expect(await llmKeyLabel("openai", "sk-proj-planted")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("cleans a provider's word and cuts it to 100 characters", async () => {
    answering({
      [ORGANIZATION]: json({
        id: "o",
        type: "x",
        name: "  Acme\u0000\u202e  Labs\n",
      }),
    });
    expect(await llmKeyLabel("anthropic", "sk-ant-api03-planted")).toBe(
      "Acme Labs",
    );
    answering({
      [ORGANIZATION]: json({ id: "o", type: "x", name: "a".repeat(300) }),
    });
    expect(await llmKeyLabel("anthropic", "sk-ant-api03-planted")).toHaveLength(
      100,
    );
  });

  it("names a ChatGPT sign-in with an id token that is not a string by its kind", async () => {
    answering({});
    const authJson = JSON.stringify({
      tokens: {
        id_token: { email: "ada@example.test" },
        access_token: "planted",
        refresh_token: "planted",
      },
    });
    expect(await llmKeyLabel("openai", authJson)).toBeNull();
    expect(calls).toEqual([]);
  });
});

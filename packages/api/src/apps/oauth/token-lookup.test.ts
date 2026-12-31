import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../lib/logger";
import { idSchema, lookUpToken } from "./token-lookup";

vi.mock("../../lib/logger", () => ({ logger: { warn: vi.fn() } }));

const schema = z.object({ id: idSchema, name: z.string() });
const ask = (answer: () => Response) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer()),
  );
  return lookUpToken("acme", "https://api.acme.example/org", schema, {
    headers: { Authorization: "Bearer tok-1" },
  });
};
const logged = () => vi.mocked(logger.warn).mock.calls.map(([why]) => why);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(logger.warn).mockClear();
});

describe("asking an app about a new token", () => {
  it("gives the checked answer, an id as text", async () => {
    const answer = await ask(() => Response.json({ id: 7, name: "Lab" }));
    expect(answer).toEqual({ id: "7", name: "Lab" });
    expect(logged()).toEqual([]);
  });

  it.each([
    {
      name: "a refusal",
      answer: () => new Response("sam@acme.example", { status: 403 }),
      why: { status: 403 },
    },
    {
      name: "an answer of another shape",
      answer: () =>
        Response.json({ id: "7", name: { of: "sam@acme.example" } }),
      why: { fields: ["name"] },
    },
    {
      name: "an answer that is not JSON",
      answer: () => new Response("<html>sam@acme.example"),
      why: { error: "SyntaxError" },
    },
    {
      name: "no answer",
      answer: () => {
        throw new TypeError("fetch failed for sam@acme.example");
      },
      why: { error: "TypeError" },
    },
  ])("gives nothing on $name, and logs only why", async ({ answer, why }) => {
    expect(await ask(answer)).toBeNull();
    expect(logged()).toEqual([{ app: "acme", ...why }]);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toMatch(
      /sam@|tok-1/,
    );
  });
});

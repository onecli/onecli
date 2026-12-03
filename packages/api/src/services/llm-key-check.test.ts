import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "./errors";
import {
  assertLlmKeyWorks,
  refusedMessage,
  setLlmKeyCheck,
} from "./llm-key-check";

const KEY = "sk-ant-api03-planted-never-logged";

describe("assertLlmKeyWorks", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    // The setup file stubs the check for every suite; this one wants it.
    setLlmKeyCheck(null);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks Anthropic's model list with the key as x-api-key, and passes on 200", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    await expect(assertLlmKeyWorks("anthropic", KEY)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.anthropic.com/v1/models?limit=1");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
  });

  it("asks OpenAI's model list as a bearer", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    await assertLlmKeyWorks("openai", KEY);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/models");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${KEY}`,
    );
  });

  it.each([401, 403])(
    "a %i is a refused key: 422, naming the field",
    async (status) => {
      fetchMock.mockResolvedValue(new Response("{}", { status }));
      const err = await assertLlmKeyWorks("openai", KEY).catch((e) => e);
      expect(err).toBeInstanceOf(ServiceError);
      expect(err.code).toBe("UNPROCESSABLE");
      expect(err.message).toBe(refusedMessage("openai"));
      expect(err.details).toMatchObject([{ field: "value", issue: "refused" }]);
      expect(err.message).not.toContain(KEY);
    },
  );

  it.each([400, 404, 429, 500, 503])(
    "a %i is no verdict on the key: it is stored",
    async (status) => {
      fetchMock.mockResolvedValue(new Response("", { status }));
      await expect(
        assertLlmKeyWorks("anthropic", KEY),
      ).resolves.toBeUndefined();
    },
  );

  it("an unreachable provider or a timeout stores the key (locked egress)", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(assertLlmKeyWorks("anthropic", KEY)).resolves.toBeUndefined();
    fetchMock.mockRejectedValueOnce(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    await expect(assertLlmKeyWorks("openai", KEY)).resolves.toBeUndefined();
  });

  it("never sends a pasted Anthropic sign-in token", async () => {
    await expect(
      assertLlmKeyWorks("anthropic", "sk-ant-oat01-planted-token"),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never sends a pasted Codex auth.json", async () => {
    const authJson = JSON.stringify({
      tokens: { access_token: "at-planted", refresh_token: "rt-planted" },
    });
    await expect(
      assertLlmKeyWorks("openai", authJson),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vitest";
import { firstFreeName, llmKeyName } from "./free-name";

describe("firstFreeName", () => {
  it("is the name itself when nothing holds it", () => {
    expect(firstFreeName("Anthropic API key", new Set())).toBe(
      "Anthropic API key",
    );
  });

  it("counts on from 2, past every name already taken", () => {
    expect(
      firstFreeName(
        "Anthropic API key",
        new Set(["Anthropic API key", "Anthropic API key 2"]),
      ),
    ).toBe("Anthropic API key 3");
  });

  it("takes a gap left by a deleted name", () => {
    expect(
      firstFreeName(
        "OpenAI API key",
        new Set(["OpenAI API key", "OpenAI API key 3"]),
      ),
    ).toBe("OpenAI API key 2");
  });

  it("is not held by a longer name that only starts the same", () => {
    expect(
      firstFreeName("OpenAI API key", new Set(["OpenAI API key (old)"])),
    ).toBe("OpenAI API key");
  });
});

describe("llmKeyName", () => {
  it("names an API key by its provider, with nothing read from the key", () => {
    expect(llmKeyName("anthropic", "sk-ant-api03-planted")).toBe(
      "Anthropic API key",
    );
    expect(llmKeyName("openai", "sk-proj-planted")).toBe("OpenAI API key");
    // Not a credential either provider issues: still by its provider.
    expect(llmKeyName("anthropic", "planted")).toBe("Anthropic API key");
  });

  it("names a subscription's credential as the account it signs in as", () => {
    expect(llmKeyName("anthropic", " sk-ant-oat01-planted\n")).toBe(
      "Claude account",
    );
    const authJson = JSON.stringify({
      tokens: { access_token: "planted", refresh_token: "planted" },
    });
    expect(llmKeyName("openai", authJson)).toBe("ChatGPT account");
  });

  it("puts what the provider says of the key after its kind", () => {
    expect(
      llmKeyName("anthropic", "sk-ant-oat01-planted", "ada@example.test"),
    ).toBe("Claude account (ada@example.test)");
    expect(llmKeyName("anthropic", "sk-ant-api03-planted", "Acme")).toBe(
      "Anthropic API key (Acme)",
    );
    expect(llmKeyName("anthropic", "sk-ant-api03-planted", null)).toBe(
      "Anthropic API key",
    );
  });
});

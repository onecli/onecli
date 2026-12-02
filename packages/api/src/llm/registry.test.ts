import { describe, expect, it } from "vitest";
import {
  LLM_PROVIDERS,
  LLM_PROVIDER_IDS,
  isLlmProviderId,
  llmProvider,
} from "./registry";

describe("LLM provider registry", () => {
  it("keys every provider by its own id", () => {
    for (const [id, provider] of Object.entries(LLM_PROVIDERS)) {
      expect(provider.id).toBe(id);
    }
  });

  it("derives the id list from the registry", () => {
    expect([...LLM_PROVIDER_IDS].sort()).toEqual(["anthropic", "openai"]);
  });

  it("ranks providers with distinct tie-break orders", () => {
    const orders = LLM_PROVIDER_IDS.map((id) => llmProvider(id).order);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it("answers own keys only, never prototype names", () => {
    expect(isLlmProviderId("anthropic")).toBe(true);
    expect(isLlmProviderId("generic")).toBe(false);
    for (const name of ["toString", "constructor", "__proto__"]) {
      expect(isLlmProviderId(name)).toBe(false);
    }
  });
});

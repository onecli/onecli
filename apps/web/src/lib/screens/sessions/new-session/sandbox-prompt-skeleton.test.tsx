import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SandboxPromptSkeleton } from "./sandbox-prompt-skeleton";

describe("the sandbox prompt's placeholder", () => {
  const html = renderToString(
    <SandboxPromptSkeleton shape="Use curl to read the docs." />,
  );

  it("is drawn in the prompt's box, with the bar for its copy button", () => {
    expect(html).toContain(">Prompt</p>");
    expect(html).toContain("h-7 w-[72px]");
    expect(html).toContain("Use curl to read the docs.");
  });

  it("is one status for a screen reader, its words hidden from sight and from it", () => {
    expect(html).toMatch(
      /^<div role="status" aria-label="Loading the prompt"[^>]*><div aria-hidden="true">/,
    );
    expect(html).toContain("text-transparent");
  });
});

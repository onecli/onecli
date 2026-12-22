import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SandboxPromptSkeleton } from "@/lib/screens/sessions/new-session/sandbox-prompt-skeleton";
import { ConnectStepSkeleton } from "./connect-step-skeleton";
import { PromptPlaceholder } from "./prompt-placeholder";

const SHAPE = "Use curl to read the docs, then follow them.";

describe("a prompt's placeholder", () => {
  const html = renderToString(<PromptPlaceholder shape={SHAPE} />);

  it("is drawn in the prompt's box, with the bar for its copy button", () => {
    expect(html).toContain(">Prompt</p>");
    expect(html).toContain("h-7 w-[72px]");
    expect(html).toContain(SHAPE);
  });

  it("wraps its words where the prompt does, hidden from sight and from screen readers", () => {
    expect(html).toMatch(/^<div aria-hidden="true">/);
    expect(html).toContain("break-words whitespace-pre-wrap");
    expect(html).toContain("text-transparent");
  });

  it("is the one frame both prompt skeletons draw, so a change to it reaches both", () => {
    const connect = renderToString(<ConnectStepSkeleton />);
    const shape = connect.match(/text-transparent[^>]*>([^<]+)</)?.[1] ?? "";
    expect(shape).not.toBe("");
    expect(connect).toBe(renderToString(<PromptPlaceholder shape={shape} />));

    expect(renderToString(<SandboxPromptSkeleton shape={SHAPE} />)).toContain(
      html,
    );
  });
});

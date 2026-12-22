import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_QUICKSTART_URL } from "./connect-prompt";

/** The placeholder as the server sends it, on a build that pins its
 *  origins (the hosted one) or not. */
const placeholderHtml = async (pinnedOrigins: boolean) => {
  vi.resetModules();
  vi.doMock("@private/browser-auth", () => ({
    bearerAuth: pinnedOrigins,
    pinnedOrigins,
  }));
  const { ConnectStepSkeleton } = await import("./connect-step-skeleton");
  return renderToString(<ConnectStepSkeleton />);
};

afterEach(() => {
  vi.doUnmock("@private/browser-auth");
});

describe("the prompt's placeholder", () => {
  it("is drawn from a self-host's prompt, its address line included, so it wraps where the prompt will", async () => {
    const html = await placeholderHtml(false);
    expect(html).toContain(`Use curl to read ${AGENT_QUICKSTART_URL}`);
    expect(html).toContain("My OneCLI API is at http://localhost:10256");
  });

  it("has no address line on the hosted build, whose prompt names none", async () => {
    const html = await placeholderHtml(true);
    expect(html).toContain(`Use curl to read ${AGENT_QUICKSTART_URL}`);
    expect(html).not.toContain("My OneCLI API is at");
  });

  it("hides its words from sight and from screen readers", async () => {
    const html = await placeholderHtml(false);
    expect(html).toMatch(/^<div aria-hidden="true">/);
    expect(html).toContain("text-transparent");
  });
});

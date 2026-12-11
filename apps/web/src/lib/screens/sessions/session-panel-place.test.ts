import { describe, expect, it } from "vitest";
import { withSessionPanel } from "./session-panel-place";

const params = (query: string) => new URLSearchParams(query);

describe("withSessionPanel", () => {
  it("opens a session's panel over the page, and keeps what the page shows", () => {
    expect(
      withSessionPanel(
        "/o/o1/v/v1/sessions",
        params("status=live&q=bot"),
        "s1",
      ),
    ).toBe("/o/o1/v/v1/sessions?status=live&q=bot&open=s1");
  });

  it("starts the panel at its log's first page, with no filter of the last one's", () => {
    expect(
      withSessionPanel(
        "/o/o1/usage",
        params("vault=v1&open=s1&logResult=blocked&logCursor=c2&logTime=24h"),
        "s2",
      ),
    ).toBe("/o/o1/usage?vault=v1&open=s2");
  });

  it("closes the panel, and leaves the page as it was", () => {
    expect(
      withSessionPanel(
        "/o/o1/v/v1/sessions",
        params("q=bot&open=s1&logCursor=c2"),
        null,
      ),
    ).toBe("/o/o1/v/v1/sessions?q=bot");
    expect(withSessionPanel("/o/o1/usage", params("open=s1"), null)).toBe(
      "/o/o1/usage",
    );
  });
});

// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectStep } from "./connect-step";

vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));

describe("the prompt step", () => {
  it("sends no prompt text from the server, so the browser's address never contradicts it", () => {
    const html = renderToString(<ConnectStep />);
    expect(html).not.toContain("agent-quickstart");
    expect(html).not.toContain("api.example.test");
    // Its placeholder: the box, with no button to press before it works.
    expect(html).toContain("Prompt");
    expect(html).not.toContain("<button");
  });

  it("shows the prompt with the browser's address once it runs in the browser", () => {
    render(<ConnectStep />);
    expect(screen.getByLabelText("Prompt")).toHaveTextContent(
      "My OneCLI API is at https://api.example.test",
    );
    expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled();
  });
});

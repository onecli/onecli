// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

vi.mock("@/lib/env", () => ({ NODE_ENV: "development" }));

const { default: SetupErrorPage } = await import("./page");

it("the command for a missing encryption key keeps the last line of a .env with no trailing newline", async () => {
  const { container } = render(
    await SetupErrorPage({
      searchParams: Promise.resolve({ code: "missing-encryption-key" }),
    }),
  );
  const command = container.querySelector("pre")?.textContent;
  expect(command).toContain(">> .env");

  const dir = mkdtempSync(join(tmpdir(), "onecli-setup-error-"));
  try {
    writeFileSync(join(dir, ".env"), "LAST=kept");
    execFileSync("sh", ["-c", command!], { cwd: dir });
    expect(readFileSync(join(dir, ".env"), "utf8")).toMatch(
      /^LAST=kept\nSECRET_ENCRYPTION_KEY=[A-Za-z0-9+/]{43}=\n$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

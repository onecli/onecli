// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Command, CommandInput } from "@onecli/ui/components/command";
import { Input } from "@onecli/ui/components/input";
import { Textarea } from "@onecli/ui/components/textarea";

// Under 16px iOS zooms the page when a field takes focus. The shared fields
// carry the touch size themselves, beside a size the caller sets.
const TOUCH_TEXT = "pointer-coarse:text-base";
const SRC = join(__dirname, "..", "..");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });

describe("field words on a touch screen", () => {
  it("draws Input, Textarea and CommandInput at 16px on touch", () => {
    render(
      <>
        <Input aria-label="input" className="text-sm" />
        <Textarea aria-label="textarea" className="font-mono text-xs" />
        <Command>
          <CommandInput aria-label="search" />
        </Command>
      </>,
    );
    for (const name of ["input", "textarea", "search"]) {
      expect(screen.getByLabelText(name)).toHaveClass(TOUCH_TEXT);
    }
  });

  // The shared fields already carry it: a call site that adds it again only
  // repeats them. A field drawn some other way may still need it.
  it("is not added again where an Input, Textarea or CommandInput is drawn", () => {
    const repeats = sourceFiles(SRC).filter((file) => {
      const text = readFileSync(file, "utf8");
      return (
        text.includes(TOUCH_TEXT) &&
        /<(Input|Textarea|CommandInput)\b/.test(text)
      );
    });
    expect(repeats.map((file) => relative(SRC, file))).toEqual([]);
  });
});

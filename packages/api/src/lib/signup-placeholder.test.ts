import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSignupPlaceholder,
  SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX,
  signupPlaceholder,
} from "./signup-placeholder";

describe("signupPlaceholder", () => {
  it("is a person nobody can sign in as or send mail to", () => {
    const placeholder = signupPlaceholder("3f1c");
    expect(placeholder.externalAuthId).toBe("signup-3f1c");
    // RFC 2606: no mail reaches a name under `.invalid`.
    expect(placeholder.email).toBe("signup-3f1c@unclaimed.invalid");
    expect(isSignupPlaceholder(placeholder.externalAuthId)).toBe(true);
  });

  it("is told apart from every sign-in id a provider issues", () => {
    for (const id of [
      "ba:9d2c",
      "local-admin",
      "sync-41aa",
      "9b0e5a3c-7f1d-4c8e-a2b4-1d3e5f7a9c0b",
      "Signup-3f1c",
      "",
    ]) {
      expect(isSignupPlaceholder(id)).toBe(false);
    }
  });
});

/** Every TypeScript source under `dir` outside tests and their helpers. */
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "testing" ? [] : sources(path);
    }
    return /\.ts$/.test(entry.name) &&
      !/(\.(test|spec)|-suite)\.ts$/.test(entry.name)
      ? [path]
      : [];
  });

/** The argument of the call that opens at `from`, to its closing bracket. */
const argumentAt = (text: string, from: number): string => {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(from, i + 1);
    }
  }
  return text.slice(from);
};

describe("a count of people", () => {
  it("never counts a sign-up's placeholder", () => {
    const root = join(import.meta.dirname, "..");
    const forgot: string[] = [];
    for (const path of sources(root)) {
      const text = readFileSync(path, "utf8");
      for (const match of text.matchAll(/\buser\.count(?=\()/g)) {
        const call = argumentAt(text, match.index + match[0].length);
        if (!call.includes("notSignupPlaceholder")) {
          forgot.push(relative(root, path));
        }
      }
    }
    // A count of every person, or of people chosen by anything but their
    // own id, must leave the placeholders out: put `notSignupPlaceholder`
    // in its `where` (`lib/signup-placeholder.ts`).
    expect(forgot).toEqual([]);
    // The fence has the one spelling the scan above looks for.
    expect(SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX).toBe("signup-");
  });
});

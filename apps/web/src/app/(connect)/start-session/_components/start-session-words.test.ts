import { describe, expect, it } from "vitest";
import { givenCount } from "./start-session-words";

describe("what a session is given, counted", () => {
  it.each([
    [1, 0, "1 service"],
    [3, 0, "3 services"],
    [0, 0, "0 services"],
    [2, 1, "2 services and 1 password manager"],
    [1, 2, "1 service and 2 password managers"],
    [0, 1, "1 password manager"],
  ])("%i and %i: %s", (services, sources, words) => {
    expect(givenCount(services, sources)).toBe(words);
  });
});

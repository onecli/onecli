import { describe, expect, it } from "vitest";

import { type Edition, parseEdition } from "./edition";

describe("parseEdition", () => {
  it.each<[string | undefined, Edition]>([
    [undefined, "onprem"],
    ["", "onprem"],
    ["onprem", "onprem"],
    ["oss", "onprem"], // legacy value
    ["cloud", "cloud"],
    ["CLOUD", "cloud"],
    ["  cloud  ", "cloud"],
    ["totally-unknown", "onprem"],
  ])("maps %p → edition %p", (raw, edition) => {
    expect(parseEdition(raw).edition).toBe(edition);
  });
});

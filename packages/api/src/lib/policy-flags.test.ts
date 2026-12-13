import { afterEach, describe, expect, it } from "vitest";
import {
  forgetBuildCapabilities,
  installBuildCapabilities,
  notePrivateBuild,
  PUBLIC_CAPABILITIES,
  restoreBuildCapabilities,
  type CapabilityStore,
} from "./build-capabilities";
import { rejectionsPointToCloud } from "./policy-flags";

// How the shared policy service phrases a capability rejection follows the
// build's answer: the public build points to OneCLI Cloud, the hosted
// behaviour keeps the scope-shaped message.
describe("rejectionsPointToCloud", () => {
  let saved: CapabilityStore | null = null;
  afterEach(() => {
    if (saved) restoreBuildCapabilities(saved);
    saved = null;
  });

  it.each([true, false])("installed %s -> %s", (answer) => {
    saved = forgetBuildCapabilities();
    installBuildCapabilities({
      ...PUBLIC_CAPABILITIES,
      rejectionsPointToCloud: answer,
    });
    expect(rejectionsPointToCloud()).toBe(answer);
  });

  it("public build: points to OneCLI Cloud", () => {
    saved = forgetBuildCapabilities();
    expect(rejectionsPointToCloud()).toBe(true);
  });

  it("private code, nothing installed: the public phrasing too", () => {
    saved = forgetBuildCapabilities();
    notePrivateBuild();
    expect(rejectionsPointToCloud()).toBe(true);
  });
});

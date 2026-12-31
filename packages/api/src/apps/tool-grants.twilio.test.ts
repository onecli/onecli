import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";
import {
  TWILIO_GRANT_CHECKED,
  TWILIO_GRANT_TOOLS,
  TWILIO_KEY_PERMISSIONS,
  twilioGrantOf,
  twilioToolScope,
} from "./twilio-grant";

const KEY = `SK${"a".repeat(32)}`;

const all = (getAppPermissionDefinition("twilio")?.groups ?? []).flatMap(
  (group) => group.tools.map((tool) => tool.id),
);

/** The grant kept for a Restricted key holding `permissions` at Twilio. */
const grantOf = (permissions: string[]): string[] => {
  const grant = twilioGrantOf(KEY, {
    sid: KEY,
    policy: { allow: permissions },
  });
  if (!grant) throw new Error("the answer must be read");
  return grant;
};

const FULL = [TWILIO_GRANT_CHECKED, ...TWILIO_GRANT_TOOLS.map(twilioToolScope)];

/** The tools a grant leaves usable, sorted. */
const usable = (grant: string[]) => {
  const out = ungrantedTools("twilio", grant);
  return all.filter((tool) => !out.has(tool)).sort();
};

describe("Twilio, by what a Restricted key holds", () => {
  it("has a line for every tool, and for no tool that is not in the catalog", () => {
    expect(Object.keys(toolScopesOf("twilio")?.tools ?? {}).sort()).toEqual(
      [...all].sort(),
    );
  });

  it("writes each entry as the grant does", () => {
    const tools = toolScopesOf("twilio")?.tools ?? {};
    for (const tool of TWILIO_GRANT_TOOLS)
      expect(tools[tool]).toEqual([twilioToolScope(tool)]);
    // The balance has no permission of its own: every answered key has it.
    expect(tools.read_usage).toEqual([TWILIO_GRANT_CHECKED]);
    expect([...TWILIO_GRANT_TOOLS, "read_usage"].sort()).toEqual(
      [...all].sort(),
    );
  });

  it("names no two permissions alike", () => {
    const names = TWILIO_KEY_PERMISSIONS.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("hides nothing from a key that is not Restricted", () => {
    const grant = twilioGrantOf(KEY, { sid: KEY, policy: null });
    expect(grant).toEqual(FULL);
    expect(ungrantedTools("twilio", grant).size).toBe(0);
    expect(missingPermissionTools("twilio", grant)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(ungrantedTools("twilio", []).size).toBe(0);
    expect(ungrantedTools("twilio", null).size).toBe(0);
    expect(ungrantedTools("twilio", undefined).size).toBe(0);
    expect(missingPermissionTools("twilio", [])).toEqual([]);
    // Entries without the mark say nothing: Twilio was not asked.
    const unmarked = [twilioToolScope("send_message")];
    expect(ungrantedTools("twilio", unmarked).size).toBe(0);
    expect(missingPermissionTools("twilio", unmarked)).toEqual([]);
  });

  it.each(TWILIO_GRANT_TOOLS)("without its entry, only %s is out", (tool) => {
    const grant = FULL.filter((entry) => entry !== twilioToolScope(tool));
    expect([...ungrantedTools("twilio", grant)]).toEqual([tool]);
    expect(missingPermissionTools("twilio", grant)).toEqual([
      {
        ...TWILIO_KEY_PERMISSIONS.filter(
          (p) => p.scope === twilioToolScope(tool),
        ).map(({ scope, name, description }) => ({
          scope,
          name,
          description,
        }))[0],
        tools: [tool],
      },
    ]);
  });

  // Twilio's own example of a Restricted key.
  it("leaves a key that only reads messages the messages and the balance", () => {
    const grant = grantOf(["/twilio/messaging/messages/read"]);
    expect(usable(grant)).toEqual(["read_messages", "read_usage"]);
    const missing = missingPermissionTools("twilio", grant);
    expect(missing.map((p) => p.tools)).toEqual(
      TWILIO_GRANT_TOOLS.filter((tool) => tool !== "read_messages").map(
        (tool) => [tool],
      ),
    );
  });

  it("leaves a key made to send and verify exactly that", () => {
    const grant = grantOf([
      "twilio/messaging/messages/create",
      "twilio/verify/verification/create",
      "twilio/verify/verification-check/create",
      "/twilio/lookup/phone-numbers/read",
    ]);
    expect(usable(grant)).toEqual(
      [
        "lookup_phone_number",
        "read_usage",
        "send_message",
        "send_verification",
      ].sort(),
    );
  });

  it("leaves a key with no permission the balance alone", () => {
    expect(usable(grantOf([]))).toEqual(["read_usage"]);
  });

  it("keeps sending apart from reading, and approving apart from sending", () => {
    expect(usable(grantOf(["twilio/messaging/messages/list"]))).not.toContain(
      "send_message",
    );
    expect(
      usable(grantOf(["twilio/verify/verification/create"])),
    ).not.toContain("update_verification");
    expect(usable(grantOf(["/twilio/voice/calls/read"]))).not.toContain(
      "place_call",
    );
  });
});

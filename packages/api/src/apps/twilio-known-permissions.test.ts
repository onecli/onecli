import { describe, expect, it } from "vitest";
import { TWILIO_GRANT_TOOLS, twilioGrantOf } from "./twilio-grant";
import {
  TWILIO_TOOL_PRODUCTS,
  twilioSheetsName,
} from "./twilio-known-permissions";

const SID = `SK${"a".repeat(32)}`;
const grantOf = (allow: string[]) =>
  twilioGrantOf(SID, { sid: SID, policy: { allow } });

describe("the permissions Twilio's sheets name", () => {
  it("covers the six products a tool is in", () => {
    expect([...TWILIO_TOOL_PRODUCTS].sort()).toEqual([
      "conversations-classic",
      "lookup",
      "messaging",
      "phone-numbers",
      "verify",
      "voice",
    ]);
  });

  it.each([
    "twilio/messaging/messages/list",
    "twilio/messaging/services.phonenumbers/read",
    "twilio/voice/calls/create",
    "twilio/verify/verification-check/create",
    "twilio/conversations-classic/services/list",
    "twilio/conversations-classic/credentials/list",
  ])("names %s", (permission) => {
    expect(twilioSheetsName(permission)).toBe(true);
  });

  it.each([
    // An action the sheets do not give the resource.
    "twilio/verify/safelist/list",
    "twilio/conversations-classic/services/update",
    // A resource, and a product, they do not have.
    "twilio/messaging/messages.bulk/create",
    "twilio/studio/flows/read",
    // Names every object has.
    "twilio/messaging/constructor/read",
    "twilio/__proto__/messages/read",
    "twilio/messaging/__proto__/read",
    // Not a whole permission.
    "twilio/messaging",
    "twilio/messaging/messages",
    "",
  ])("does not name %j", (permission) => {
    expect(twilioSheetsName(permission)).toBe(false);
  });

  // Each tool's rule is written against the sheets: one that matched no
  // permission they name could never keep its tool.
  it("has, for every tool, a named permission that keeps it", () => {
    const kept = new Set<string>();
    for (const product of TWILIO_TOOL_PRODUCTS) {
      for (const action of ["list", "read", "create", "update", "delete"]) {
        for (const resource of RESOURCES[product] ?? []) {
          const permission = `twilio/${product}/${resource}/${action}`;
          if (!twilioSheetsName(permission)) continue;
          for (const entry of grantOf([permission]) ?? []) kept.add(entry);
        }
      }
    }
    expect(
      TWILIO_GRANT_TOOLS.filter((tool) => !kept.has(`twilio:${tool}`)),
    ).toEqual([]);
  });
});

/** One resource or more per product that a tool's calls are on. */
const RESOURCES: Record<string, string[]> = {
  messaging: ["messages", "services"],
  voice: ["calls", "outgoing-caller-ids"],
  "phone-numbers": ["active-numbers"],
  lookup: ["phone-numbers"],
  verify: ["service", "verification"],
  "conversations-classic": ["conversations", "services"],
};

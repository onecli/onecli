// What a Twilio API key may do, as a connection keeps it.
//
// A key is not given permissions when it is connected: they are set on the
// key at Twilio. A Restricted key holds a list of them, one per call
// (`/twilio/messaging/messages/read`), and Twilio's Key resource gives the
// list back (twilio.com/docs/iam/api-keys/key-resource-v1, "Fetch a Key
// resource"). When the key may read itself, what it holds is kept in the
// connection's grant, so the dashboard can list only the tools the key can
// use. When it may not, nothing is kept and nothing is concluded.
//
// Twilio's permissions are finer than the tools: one to list messages and
// one to read one, where the app has one tool for both. So the grant keeps
// one entry per tool, held when the key holds ANY permission for a call the
// tool makes. Which permission is for which call is from Twilio's sheets,
// one per product, linked from
// twilio.com/docs/iam/api-keys/restricted-api-keys ("Permissions available
// with Restricted API keys").
//
// CLIENT-SAFE: data only.

import {
  TWILIO_TOOL_PRODUCTS,
  twilioSheetsName,
} from "./twilio-known-permissions";
import { asRecord } from "../lib/connection-display";
import type { OAuthPermission } from "./types";
import type { ToolScopes } from "./tool-scopes";

/** In a grant: Twilio was asked what the key may do, and answered. Without
 *  it the entries below say nothing, whether they are there or not. */
export const TWILIO_GRANT_CHECKED = "twilio:checked";

/** A tool's entry in a grant: `twilio:send_message`. */
export const twilioToolScope = (tool: string): string => `twilio:${tool}`;

/** The resources of Conversations that a tool's paths reach. */
const CONVERSATIONS =
  "conversations|messages|messages\\.metadata|messages\\.receipts|participants|webhooks|users|users\\.conversations|roles|participant-conversations|configuration|configuration\\.webhooks|services\\.bindings|services\\.configuration\\.notifications";

/** What can be read under a Verify service. */
const VERIFY_READS =
  "service|verification|access-token|entity|factor|challenge|webhook|rate-limit|bucket";

interface TwilioToolGrant extends Omit<OAuthPermission, "scope"> {
  /** The tool the entry is for. */
  tool: string;
  /** The key's permissions that make a call of the tool, written as Twilio
   *  writes them but for the slash some sheets start them with. */
  holds: RegExp;
}

/**
 * The tools a Restricted key can lack, each with the permissions of its
 * calls. `read_usage` is not here: no sheet names a permission for the
 * balance, and a key that could not read it was refused when it connected.
 * Its usage records do have one, in the Usage sheet, so the tool is
 * listed for a key that reads the balance and not the records.
 */
const TOOL_GRANTS: TwilioToolGrant[] = [
  {
    // Messaging sheet: messages and their media.
    tool: "read_messages",
    name: "Read messages",
    description: "List and read messages and their media",
    access: "read",
    holds: /^twilio\/messaging\/messages(\.media)?\/(list|read)$/,
  },
  {
    // Voice sheet: calls, their notifications, events and recordings.
    tool: "read_calls",
    name: "Read calls",
    description: "List and read calls and their recordings",
    access: "read",
    holds:
      /^twilio\/voice\/(calls|calls\.notifications|calls\.recordings|recordings|recordings\.add-ons(\.payload(\.data)?)?|request-inspector)\/(list|read)$/,
  },
  {
    // Phone Numbers sheet, and the Voice sheet for caller IDs.
    tool: "read_phone_numbers",
    name: "Read phone numbers",
    description: "List the account's numbers and the numbers to buy",
    access: "read",
    holds:
      /^twilio\/(phone-numbers\/active-numbers\/(list|read)|phone-numbers\/available-numbers\/list|voice\/outgoing-caller-ids\/list)$/,
  },
  {
    // Lookup sheet.
    tool: "lookup_phone_number",
    name: "Look up phone numbers",
    description: "Validate a phone number and read its carrier",
    access: "read",
    holds: /^twilio\/lookup\/phone-numbers\/read$/,
  },
  {
    // Messaging sheet: services and their senders.
    tool: "read_messaging_services",
    name: "Read messaging services",
    description: "List messaging services and their senders",
    access: "read",
    holds: /^twilio\/messaging\/services(\.[a-z0-9-]+)?\/(list|read)$/,
  },
  {
    // Verify sheet: everything under a service.
    tool: "read_verify_services",
    name: "Read verify services",
    description: "List verification services and read a verification",
    access: "read",
    holds: new RegExp(`^twilio/verify/(${VERIFY_READS})/(list|read)$`),
  },
  {
    // Conversations (classic) sheet.
    tool: "read_conversations",
    name: "Read conversations",
    description: "List conversations, their messages and participants",
    access: "read",
    holds: new RegExp(
      `^twilio/conversations-classic/((${CONVERSATIONS})/(list|read)|services/(list|read))$`,
    ),
  },
  {
    tool: "send_message",
    name: "Send messages",
    description: "Send an SMS, MMS or WhatsApp message",
    access: "write",
    holds: /^twilio\/messaging\/messages\/create$/,
  },
  {
    tool: "manage_messages",
    name: "Update or delete messages",
    description: "Cancel, redact or delete a message and its media",
    access: "write",
    holds:
      /^twilio\/messaging\/(messages\/(update|delete)|messages\.media\/delete|messages\.feedback\/create)$/,
  },
  {
    tool: "place_call",
    name: "Place calls",
    description: "Start an outbound phone call",
    access: "write",
    holds: /^twilio\/voice\/calls\/create$/,
  },
  {
    tool: "manage_calls",
    name: "Update or delete calls",
    description: "Redirect or end a call, or delete a call or recording",
    access: "write",
    holds:
      /^twilio\/voice\/(calls\/(update|delete)|calls\.recordings\/(create|update|delete)|calls\.notifications\/delete|recordings\/delete|recordings\.add-ons\/delete)$/,
  },
  {
    // The Voice sheet gives a second permission for releasing a number.
    tool: "manage_phone_numbers",
    name: "Manage phone numbers",
    description: "Buy a phone number, configure it or release it",
    access: "write",
    holds:
      /^twilio\/(phone-numbers\/active-numbers\/(create|update|delete)|voice\/sip\.emergency-addresses\/delete)$/,
  },
  {
    tool: "send_verification",
    name: "Send verification codes",
    description: "Send a one-time code and check it",
    access: "write",
    holds: /^twilio\/verify\/(verification|verification-check)\/create$/,
  },
  {
    tool: "update_verification",
    name: "Approve or cancel verifications",
    description: "Mark a verification approved, or cancel it",
    access: "write",
    holds: /^twilio\/verify\/verification\/update$/,
  },
  {
    tool: "manage_verify_services",
    name: "Manage verify services",
    description: "Create, update or delete verification services",
    access: "write",
    holds: /^twilio\/verify\/service\/(create|update|delete)$/,
  },
  {
    tool: "manage_messaging_services",
    name: "Manage messaging services",
    description: "Create, update or delete messaging services and senders",
    access: "write",
    holds:
      /^twilio\/messaging\/services(\.[a-z0-9-]+)?\/(create|update|delete)$/,
  },
  {
    tool: "manage_conversations",
    name: "Manage conversations",
    description: "Create conversations, add participants and send messages",
    access: "write",
    holds: new RegExp(
      `^twilio/conversations-classic/((${CONVERSATIONS})/(create|update|delete)|services/(create|delete))$`,
    ),
  },
];

/** The tools whose entry a grant can hold, in the order of the list. */
export const TWILIO_GRANT_TOOLS: readonly string[] = TOOL_GRANTS.map(
  (grant) => grant.tool,
);

/** What a key can be allowed, one per tool a Restricted key can lack. */
export const TWILIO_KEY_PERMISSIONS: OAuthPermission[] = TOOL_GRANTS.map(
  ({ tool, name, description, access }) => ({
    scope: twilioToolScope(tool),
    name,
    description,
    access,
  }),
);

/** One entry per tool. The balance has no permission in Twilio's sheets,
 *  and a key that connected could read it. */
export const TWILIO_TOOL_SCOPES: ToolScopes = {
  tools: {
    read_usage: [TWILIO_GRANT_CHECKED],
    ...Object.fromEntries(
      TWILIO_GRANT_TOOLS.map((tool) => [tool, [twilioToolScope(tool)]]),
    ),
  },
};

const FULL_GRANT: readonly string[] = [
  TWILIO_GRANT_CHECKED,
  ...TWILIO_GRANT_TOOLS.map(twilioToolScope),
];

/** A permission as Twilio writes one: `/twilio/<product>/<resource>/<action>`,
 *  with or without the first slash. Never a pattern. */
const PERMISSION = /^\/?twilio\/[a-z0-9./-]+$/;

/**
 * What a grant keeps of Twilio's answer for the key `sid`, or null when
 * the answer is not one this reads for sure.
 *
 * - `policy: null`: the key is not a Restricted one. Twilio's page shows it
 *   for a Standard key, which is allowed every call but the ones for
 *   accounts and keys, and no tool makes those. Every entry is kept.
 * - `policy: { allow: [...] }`: a Restricted key and its permissions. The
 *   entries of the tools they reach are kept.
 * - Anything else (no `policy`, another key's answer, a policy with more
 *   than `allow` in it, an entry that is not a permission): null.
 * - A permission under a product a tool is in that Twilio's sheets did not
 *   name when they were read: null. Twilio adds permissions, and a key
 *   that holds a new one may make a call this would take it to lack.
 */
export const twilioGrantOf = (sid: string, body: unknown): string[] | null => {
  const key = asRecord(body);
  if (key?.sid !== sid) return null;
  if (key.policy === null) return [...FULL_GRANT];
  const policy = asRecord(key.policy);
  if (!policy || Object.keys(policy).length !== 1) return null;
  const { allow } = policy;
  if (!Array.isArray(allow)) return null;
  const held: string[] = [];
  for (const entry of allow) {
    if (typeof entry !== "string") return null;
    const permission = entry.trim().toLowerCase();
    if (!PERMISSION.test(permission)) return null;
    const named = permission.replace(/^\//, "");
    const product = named.split("/")[1] ?? "";
    if (TWILIO_TOOL_PRODUCTS.includes(product) && !twilioSheetsName(named))
      return null;
    held.push(named);
  }
  return [
    TWILIO_GRANT_CHECKED,
    ...TOOL_GRANTS.filter((grant) =>
      held.some((permission) => grant.holds.test(permission)),
    ).map((grant) => twilioToolScope(grant.tool)),
  ];
};

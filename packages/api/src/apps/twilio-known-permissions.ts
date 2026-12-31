// The permissions Twilio's sheets name for the products the app has tools
// in, by product and resource, each with its actions. From the sheets linked
// on https://www.twilio.com/docs/iam/api-keys/restricted-api-keys, read on
// 23 December 2026. Twilio revises the sheets a few times a year.
//
// It is here to tell a permission that is for another call (in the list, no
// tool waits on it) from one Twilio added since (not in the list: what it
// opens is not known, so nothing is concluded of a key that holds one).

const KNOWN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "conversations-classic": {
    configuration: "read update",
    "configuration.addresses": "create delete list read update",
    "configuration.webhooks": "create list",
    conversations: "create delete list read update",
    credentials: "create delete list read update",
    messages: "create delete list read update",
    "messages.metadata": "read",
    "messages.receipts": "list read",
    "participant-conversations": "list",
    participants: "create delete list read update",
    roles: "create delete list read update",
    services: "create delete list read",
    "services.bindings": "delete list read",
    "services.configuration.notifications": "read update",
    users: "create delete list read update",
    "users.conversations": "delete list read update",
    webhooks: "create delete list read update",
  },
  lookup: {
    "phone-numbers": "read",
  },
  messaging: {
    "content-templates": "create delete list read update",
    deactivations: "list",
    messages: "create delete list read update",
    "messages.feedback": "create",
    "messages.media": "delete list read",
    pricing: "list read",
    services: "create delete list read update",
    "services.alphasenders": "create delete list read",
    "services.channelsenders": "list read",
    "services.phonenumbers": "create delete list read",
    "services.shortcodes": "create delete list read",
    "services.usa2p-campaign": "create delete list read",
    "services.usa2p-usecase": "list",
    "whatsapp-senders": "create delete list read update",
  },
  "phone-numbers": {
    "active-numbers": "create delete list read update",
    "available-numbers": "list",
    "regulatory-compliance.bundle-copies": "create list",
    "regulatory-compliance.bundles": "create delete list read update",
    "regulatory-compliance.bundles.replace-items": "update",
    "regulatory-compliance.end-users": "create delete list read update",
    "regulatory-compliance.end-users-types": "list read",
    "regulatory-compliance.evaluations": "create list read",
    "regulatory-compliance.item-assignments": "create delete list read",
    "regulatory-compliance.regulations": "list read",
    "regulatory-compliance.supporting-documents":
      "create delete list read update",
    "regulatory-compliance.supporting-documents-types": "list read",
  },
  verify: {
    "access-token": "create read",
    bucket: "create delete list read update",
    challenge: "create list read update",
    entity: "create delete list read",
    factor: "create delete list read update",
    "push-notification": "create",
    "rate-limit": "create delete list read update",
    safelist: "create delete read",
    service: "create delete list read update",
    verification: "create read update",
    "verification-attempt": "list read",
    "verification-attempts-summary": "read",
    "verification-check": "create",
    "verification-template": "list",
    webhook: "create delete list read update",
  },
  voice: {
    "byoc-trunks": "create delete list read update",
    calls: "create delete list read update",
    "calls.notifications": "delete list read",
    "calls.recordings": "create delete list read update",
    conferences: "list read update",
    "conferences.participants": "create delete list read update",
    "conferences.recordings": "list update",
    "connection-policies": "create delete list read update",
    "connection-policies.targets": "create delete list read update",
    "insights.call.annotations": "read update",
    "insights.call.events": "list",
    "insights.call.metrics": "list",
    "insights.call.summaries": "list read",
    "insights.conference.participants": "list read",
    "insights.conference.summaries": "list read",
    "insights.settings": "read update",
    "intelligence.operator-attachment": "create delete list",
    "intelligence.operators": "list read",
    "intelligence.operators-results": "read",
    "intelligence.operators-types": "list read",
    "intelligence.operators.custom": "create delete list read update",
    "intelligence.operators.prebuilt": "list read",
    "intelligence.services": "create delete list read update",
    "intelligence.transcript-media": "read",
    "intelligence.transcript-sentences": "read",
    "intelligence.transcripts": "create delete list read",
    "ip-records": "create list read update",
    "outgoing-caller-ids": "create delete list read update",
    queues: "create delete list read update",
    "queues.member": "list read update",
    recordings: "delete list read",
    "recordings.add-ons": "delete list read",
    "recordings.add-ons.payload": "list read",
    "recordings.add-ons.payload.data": "read",
    "request-inspector": "read",
    "sip.credential-list-mappings": "create delete list read",
    "sip.credential-lists": "create delete list read update",
    "sip.domains": "create delete list read update",
    "sip.domains.registrations.credential-list-mappings":
      "create delete list read",
    "sip.emergency-addresses": "create delete",
    "sip.ip-acl-mappings": "create delete list read",
    "sip.ip-acls": "create delete list read update",
    "sip.ip-addresses": "create delete list read update",
    "source-ip-mappings": "create delete list read update",
    transcriptions: "delete list read",
    "twiml.apps": "read",
  },
};

/** The products a tool's calls are in. */
export const TWILIO_TOOL_PRODUCTS: readonly string[] = Object.keys(KNOWN);

/**
 * Whether Twilio's sheets name the permission (`twilio/<product>/<resource>/
 * <action>`, no first slash). Only asked of a permission under one of
 * `TWILIO_TOOL_PRODUCTS`.
 */
export const twilioSheetsName = (permission: string): boolean => {
  const [, product, ...rest] = permission.split("/");
  const action = rest.pop();
  const resources = product ? KNOWN[product] : undefined;
  if (!resources || !action) return false;
  const resource = rest.join("/");
  return (
    Object.hasOwn(resources, resource) &&
    (resources[resource] ?? "").split(" ").includes(action)
  );
};

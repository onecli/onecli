import { describe, expect, it } from "vitest";
import { offersAlwaysAllow, reachesSomeone } from "./always-allow";

/**
 * The one classifier behind every "Always allow" button: offered for every
 * change that stays inside the account (creates, updates, deletes, labels,
 * drafts), hidden for what reaches another person (a send, a reply, a share,
 * an invite, a public post). Pinned against real API shapes, including the
 * Gmail ones Claude's own permission prompts were compared with.
 */
describe("reachesSomeone", () => {
  it.each([
    // Gmail: Claude offers Always allow for drafts, labels, read/unread...
    ["POST", "/gmail/v1/users/me/drafts", "Create draft"],
    ["DELETE", "/gmail/v1/users/me/drafts/r123", "Delete draft"],
    [
      "POST",
      "/gmail/v1/users/me/messages/18c2f/modify",
      "Modify message labels",
    ],
    [
      "POST",
      "/gmail/v1/users/me/messages/18c2f/trash",
      "Move message to trash",
    ],
    ["POST", "/gmail/v1/users/me/messages/batchModify", undefined],
    ["POST", "/gmail/v1/users/me/labels", undefined],
    // CRMs: creates, updates, deletes of records are all offered.
    ["POST", "/v2/objects/people/records", "Create record"],
    ["PATCH", "/v2/objects/people/records/4f9c2d1e", "Update record"],
    ["DELETE", "/v2/objects/people/records/4f9c2d1e", "Delete record"],
    [
      "PUT",
      "/v2/objects/people/records?matching_attribute=email_addresses",
      undefined,
    ],
    ["POST", "/crm/v3/objects/contacts/batch/update", undefined],
    [
      "PATCH",
      "/services/data/v62.0/sobjects/Contact/003Ws00000AbCdEIAV",
      "Update Contact",
    ],
    // Sheets / Drive: writes to the user's own files.
    ["POST", "/v4/spreadsheets/1AtF/values:batchUpdate", undefined],
    ["PATCH", "/drive/v3/files/abc", "Update file"],
    ["DELETE", "/drive/v3/files/abc", "Delete file"],
    // Words that only LOOK like reach words never trip it.
    ["POST", "/v1/sender_profiles", undefined],
    ["PATCH", "/v1/postgres/databases/1", undefined],
    ["POST", "/api/v2/tickets/1/forwarding_rules", undefined],
    // Every read is offered, whatever its path says.
    ["GET", "/gmail/v1/users/me/messages/18c2f", "Read message"],
    ["GET", "/v1/chat/completions", undefined],
    ["GET", "/conversations/1/messages", undefined],
    // Editing an existing message (a label, a flag) stays inside the account.
    ["PATCH", "/v1.0/me/messages/AAMk", "Update message"],
    // Taking access away notifies no one.
    ["DELETE", "/repos/acme/web/collaborators/alex", undefined],
    ["DELETE", "/drive/v3/files/abc/permissions/p1", undefined],
    // Events that are not a calendar's (a product's own event log).
    ["POST", "/v1/events", undefined],
  ])("offers %s %s", (method, path, title) => {
    expect(reachesSomeone({ method, path, title })).toBe(false);
  });

  it.each([
    // Gmail / Outlook: sends, replies, forwards.
    ["POST", "/gmail/v1/users/me/messages/send", "Send email"],
    ["POST", "/gmail/v1/users/me/drafts/send", "Send existing draft"],
    ["POST", "/v1.0/me/sendMail", "Send email"],
    ["POST", "/v1.0/me/messages/AAMk/reply", undefined],
    ["POST", "/v1.0/me/messages/AAMk/replyAll", undefined],
    ["POST", "/v1.0/me/messages/AAMk/forward", undefined],
    ["POST", "/v1.0/me/messages/AAMk/send", undefined],
    // Chat / social: a created message or post is delivered.
    ["POST", "/api/chat.postMessage", undefined],
    ["POST", "/v1/spaces/AAA/messages", undefined],
    ["POST", "/channels/123/messages", undefined],
    ["POST", "/2/tweets", undefined],
    ["POST", "/rest/posts", undefined],
    ["POST", "/2/dm_conversations/with/123/messages", undefined],
    // Twilio: SMS and calls.
    ["POST", "/2010-04-01/Accounts/AC1/Messages.json", undefined],
    ["POST", "/2010-04-01/Accounts/AC1/Calls.json", "Place call"],
    // Sharing, inviting, notifying, publishing.
    ["POST", "/drive/v3/files/abc/permissions", "Share"],
    ["POST", "/calendar/v3/calendars/x/acl", "Share calendar"],
    ["POST", "/orgs/acme/invitations", "Invite organization members"],
    ["POST", "/v1/notify", undefined],
    ["POST", "/sites/abc/publish", "Publish site"],
    ["POST", "/v2/customers/1/send_contract", "Send contract"],
    // The card's title alone decides when the path says nothing.
    ["POST", "/v1/actions/8f2a", "Send verification code"],
    ["POST", "/v1/actions/8f2a", "Reply to and solve"],
    // Granting or changing access, whatever the method (a PUT invites too).
    ["PUT", "/repos/acme/web/collaborators/alex", undefined],
    ["PATCH", "/drive/v3/files/abc/permissions/p1", undefined],
    ["POST", "/v1/spaces/AAA/members", undefined],
    ["POST", "/api/v4/projects/1/members", undefined],
    // Comments notify watchers and mentions.
    ["POST", "/repos/acme/web/issues/12/comments", "Create comment"],
    ["POST", "/v2/threads/t1/comments", undefined],
    // Calendar events invite (and cancel for) their attendees.
    ["POST", "/calendar/v3/calendars/primary/events", "Create event"],
    ["PATCH", "/calendar/v3/calendars/primary/events/e1", undefined],
    ["DELETE", "/calendar/v3/calendars/primary/events/e1", undefined],
    ["POST", "/v1.0/me/events", undefined],
  ])("hides %s %s", (method, path, title) => {
    expect(reachesSomeone({ method, path, title })).toBe(true);
  });
});

describe("offersAlwaysAllow", () => {
  const tool = { serviceId: "service-1", toolId: "update_record" };
  const update = {
    method: "PATCH",
    path: "/v2/objects/people/records/1",
    alwaysAllowTool: tool,
  };
  const remove = {
    method: "DELETE",
    path: "/v2/objects/people/records/1",
    alwaysAllowTool: { ...tool, toolId: "delete_record" },
  };

  it("a card offers it only when no request on it reaches someone", () => {
    const send = {
      method: "POST",
      path: "/gmail/v1/users/me/messages/send",
      alwaysAllowTool: { serviceId: "service-2", toolId: "send_email" },
    };
    expect(offersAlwaysAllow([update])).toBe(true);
    expect(offersAlwaysAllow([update, remove])).toBe(true);
    expect(offersAlwaysAllow([update, send])).toBe(false);
    expect(offersAlwaysAllow([])).toBe(false);
  });

  it("and only when every request names a tool the click can flip", () => {
    // A request the catalog does not describe (an "all other writes"
    // catch-all, a custom rule, the Default Rule, a secret) has no
    // permission row to flip: the click would change nothing the user can
    // see, so it is not offered.
    const unlisted = {
      method: "POST",
      path: "/services/data/v62.0/composite/sobjects",
    };
    expect(offersAlwaysAllow([unlisted])).toBe(false);
    expect(offersAlwaysAllow([{ ...unlisted, alwaysAllowTool: null }])).toBe(
      false,
    );
    expect(offersAlwaysAllow([update, unlisted])).toBe(false);
  });
});

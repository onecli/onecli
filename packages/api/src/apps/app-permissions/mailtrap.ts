import { toolFactory, type AppPermissionDefinition } from "./types";

const core = toolFactory("mailtrap.io");
const sandbox = toolFactory("sandbox.api.mailtrap.io");
const transactional = toolFactory("send.api.mailtrap.io");
const bulk = toolFactory("bulk.api.mailtrap.io");
const messages = "/api/sandboxes/*/messages";
const legacyMessages = "/api/accounts/*/inboxes/*/messages";

export const mailtrapPermissions: AppPermissionDefinition = {
  provider: "mailtrap",
  groups: [
    {
      category: "read",
      tools: [
        core(
          "list_accounts",
          "List accounts",
          "List Mailtrap accounts accessible to the token",
          "/api/accounts",
          ["GET"],
        ),
        // Sandbox and project settings can contain SMTP credentials or
        // sharing links. List messages by sandbox ID instead.
        core(
          "list_sandbox_messages",
          "List sandbox messages",
          "List messages captured in a sandbox",
          messages,
          ["GET"],
          [legacyMessages],
        ),
        core(
          "read_sandbox_messages",
          "Inspect sandbox messages",
          "Read captured message content, headers, and analysis",
          `${messages}/*/`,
          ["GET"],
          [
            `${legacyMessages}/*/`,
            ...[messages, legacyMessages].flatMap((path) =>
              [
                "body.txt",
                "body.raw",
                "body.htmlsource",
                "body.html",
                "body.eml",
                "mail_headers",
                "spam_report",
                "analyze",
              ].map((view) => `${path}/*/${view}`),
            ),
          ],
        ),
        core(
          "read_sandbox_attachments",
          "Read sandbox attachments",
          "List and download attachments from captured messages",
          `${messages}/*/attachments`,
          ["GET"],
          [
            `${messages}/*/attachments/*/`,
            `${legacyMessages}/*/attachments`,
            `${legacyMessages}/*/attachments/*/`,
          ],
        ),
        core(
          "read_email_logs",
          "Read live email logs",
          "List and inspect live delivery records",
          "/api/email_logs",
          ["GET"],
          ["/api/email_logs/*/"],
        ),
      ],
    },
    {
      category: "write",
      tools: [
        sandbox(
          "send_sandbox_email",
          "Send to sandbox",
          "Capture individual or batched test emails in a sandbox",
          "/api/send/*/",
          ["POST"],
          ["/api/batch/*/"],
        ),
        core(
          "update_sandbox_message",
          "Update sandbox message",
          "Change the read status of a captured message",
          `${messages}/*/`,
          ["PATCH"],
        ),
        core(
          "delete_sandbox_message",
          "Delete sandbox message",
          "Remove a captured message from its sandbox",
          `${messages}/*/`,
          ["DELETE"],
        ),
        transactional(
          "send_transactional_email",
          "Send live transactional email",
          "Deliver individual or batched transactional emails to recipients",
          "/api/send",
          ["POST"],
          ["/api/batch"],
        ),
        bulk(
          "send_bulk_email",
          "Send live bulk email",
          "Deliver individual or batched emails through the bulk stream",
          "/api/send",
          ["POST"],
          ["/api/batch"],
        ),
      ],
    },
  ],
};

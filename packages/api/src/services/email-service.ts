import { db } from "@onecli/db";
import { RESEND_API_KEY } from "../lib/env";
import { logger } from "../lib/logger";
import { createUnsubscribeToken } from "./unsubscribe-token";

import { getSelfUrl } from "../providers";

/**
 * Whether this deployment can send email at all.
 *
 * Read the configuration directly rather than inferring it from `sendEmail`'s
 * return: that is `null` for four different reasons — no key, a blocked
 * recipient, a suppressed duplicate, and a Resend error — so it cannot tell
 * "this deployment does not do email" apart from "that one message did not go".
 * (`deliverEmail` tells the last three apart.)
 *
 * Callers use this to stop promising a delivery that was never attempted, and
 * to hide affordances (a password-reset link) that would go nowhere.
 */
export const isEmailConfigured = (): boolean => Boolean(RESEND_API_KEY.trim());

export interface SendEmailOptions {
  from: string;
  replyTo: string;
  to: string;
  /** Optional CC recipient(s). Not subject to the blocked/duplicate checks. */
  cc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  /** ISO-8601 datetime — Resend will hold the email until then (max 72h). */
  scheduledAt?: string;
  /** Skip the duplicate check (e.g. for forwarding replies that may repeat). */
  skipDuplicateCheck?: boolean;
  /** Mail to the OneCLI team's own inbox. It carries no unsubscribe
   *  headers (one click, or a scanner following it, would block the inbox
   *  for good) and skips the bad-email check (one bounce must not stop it). */
  internal?: boolean;
  /** Resend sends one mail per key and answers a repeat within 24 hours as
   *  it did the first, so a caller may safely try again. At most 256
   *  characters. */
  idempotencyKey?: string;
}

/**
 * What became of a mail. `sent`: Resend took it. `skipped`: it was not to
 * go (no key, a blocked recipient, a duplicate). `failed`: it did not go,
 * and `retryable` says whether the same mail could go later (Resend's rate
 * limit, a quota, an outage) or never will (it refused the message).
 */
export type EmailDelivery =
  | { status: "sent"; resendId: string | null }
  | { status: "skipped" }
  | { status: "failed"; retryable: boolean };

/** Too many calls or a quota (429), or Resend's own trouble (5xx). A
 *  repeat that arrived while the first was still being sent (409,
 *  `concurrent_idempotent_requests`) may ask again too. */
const isRetryable = (status: number, body: string): boolean =>
  status === 429 ||
  status >= 500 ||
  (status === 409 && body.includes("concurrent_idempotent_requests"));

/**
 * Send an email via Resend with bad-email and duplicate checks, and say
 * what became of it.
 *
 * 1. Checks `email_suppressions` — skips bounced/complained addresses
 *    (not for `internal` mail).
 * 2. Checks `email_events` — prevents duplicate sends for the same
 *    recipient + subject combo.
 * 3. Sends via Resend API.
 * 4. Logs a synthetic "email.sent" row into `email_events` so future
 *    duplicate checks and the webhook table stay consistent.
 *
 * No log line names the recipient: `email_events` holds the address, and
 * each line has the id that finds it there.
 */
export const deliverEmail = async (
  opts: SendEmailOptions,
): Promise<EmailDelivery> => {
  if (!RESEND_API_KEY) {
    logger.warn("RESEND_API_KEY not set, skipping email");
    return { status: "skipped" };
  }

  const {
    from,
    replyTo,
    to,
    cc,
    subject,
    text,
    html,
    scheduledAt,
    skipDuplicateCheck,
    internal = false,
    idempotencyKey,
  } = opts;

  // 1. Skip bad emails (bounced / complained)
  const bad = internal
    ? null
    : await db.resendBadEmail.findFirst({
        where: { email: to },
        select: { id: true },
      });
  if (bad) {
    logger.info(
      { suppressionId: bad.id, subject },
      "skipping email — bad email",
    );
    return { status: "skipped" };
  }

  // 2. Duplicate check — same recipient + subject already sent
  if (!skipDuplicateCheck) {
    const duplicate = await db.resendWebhook.findFirst({
      where: {
        emailTo: { contains: to },
        emailSubject: subject,
      },
      select: { id: true },
    });
    if (duplicate) {
      logger.info(
        { emailEventId: duplicate.id, subject },
        "skipping email — already sent",
      );
      return { status: "skipped" };
    }
  }

  // 3. Send via Resend. Unsubscribe headers only when a token can be
  // minted — with no UNSUBSCRIBE_TOKEN_SECRET the URL would be forgeable,
  // so the mail goes out without the one-click headers instead. Internal
  // mail never carries them.
  const unsubscribeUrl = internal ? null : buildUnsubscribeUrl(to);
  const payload: Record<string, unknown> = {
    from,
    to: [to],
    reply_to: replyTo,
    subject,
    ...(unsubscribeUrl && {
      headers: {
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    }),
  };
  if (cc) payload.cc = Array.isArray(cc) ? cc : [cc];
  if (text) payload.text = text;
  if (html) payload.html = html;
  if (scheduledAt) payload.scheduled_at = scheduledAt;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
      ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errBody = await res.text();
    const retryable = isRetryable(res.status, errBody);
    logger.error(
      {
        status: res.status,
        // Resend may quote the address it refused.
        body: errBody.replaceAll(to, "[recipient]"),
        subject,
        retryable,
      },
      "email send failed",
    );
    return { status: "failed", retryable };
  }

  const data = (await res.json()) as { id?: string };
  const resendId = data.id ?? null;

  // 4. Log synthetic row
  if (resendId) {
    const eventType = scheduledAt ? "email.scheduled" : "email.sent";
    await db.resendWebhook.create({
      data: {
        eventType,
        emailSubject: subject,
        emailFrom: from,
        emailTo: JSON.stringify([to]),
        eventData: {
          syntheticEvent: true,
          resendId,
          ...(scheduledAt && { scheduledAt }),
        },
      },
    });
    logger.info({ subject, resendId, eventType }, "email queued");
  }

  return { status: "sent", resendId };
};

/** `deliverEmail` for a caller that only asks whether the mail went: its
 *  Resend message ID, or null when it was skipped or failed. */
export const sendEmail = async (
  opts: SendEmailOptions,
): Promise<string | null> => {
  const delivery = await deliverEmail(opts);
  return delivery.status === "sent" ? delivery.resendId : null;
};

export const buildUnsubscribeUrl = (email: string): string | null => {
  const token = createUnsubscribeToken(email);
  if (!token) return null;
  return `${getSelfUrl()}/v1/webhooks/unsubscribe?token=${token}`;
};

/**
 * Cancel any scheduled (not yet sent) emails for a recipient.
 * Looks up "email.scheduled" rows in email_events, extracts the
 * Resend ID, and calls the Resend cancel API.
 */
export const cancelScheduledEmails = async (
  recipientEmail: string,
): Promise<void> => {
  if (!RESEND_API_KEY) return;

  const scheduled = await db.resendWebhook.findMany({
    where: {
      eventType: "email.scheduled",
      emailTo: { contains: recipientEmail, mode: "insensitive" },
    },
    select: { id: true, eventData: true, emailSubject: true },
  });

  if (scheduled.length === 0) {
    logger.info(
      { email: recipientEmail },
      "no scheduled emails found to cancel",
    );
    return;
  }

  logger.info(
    { email: recipientEmail, count: scheduled.length },
    "cancelling scheduled emails",
  );

  for (const row of scheduled) {
    const data = row.eventData as { resendId?: string } | null;
    const resendId = data?.resendId;
    if (!resendId) continue;

    try {
      const res = await fetch(
        `https://api.resend.com/emails/${resendId}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}` },
        },
      );

      if (res.ok) {
        // Mark as cancelled so it won't be picked up again
        await db.resendWebhook.update({
          where: { id: row.id },
          data: { eventType: "email.cancelled" },
        });
        logger.info(
          { resendId, email: recipientEmail, subject: row.emailSubject },
          "scheduled email cancelled",
        );
      } else {
        const errBody = await res.text();
        logger.warn(
          {
            resendId,
            email: recipientEmail,
            subject: row.emailSubject,
            status: res.status,
            body: errBody,
          },
          "resend cancel API failed",
        );
      }
    } catch (err) {
      logger.warn({ err, resendId }, "failed to cancel scheduled email");
    }
  }
};

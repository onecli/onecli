import { appOrigin } from "../lib/public-origins";
import { sendEmail } from "./email-service";

/**
 * The one mail a sign-up sends: to the address the agent said is its
 * person's, with a link to the claim page.
 *
 * The words are fixed. Nothing the agent wrote is in them, not even its
 * machine's name, so the mail cannot carry a stranger's message. The link
 * holds no secret: the page behind it asks the person to sign in as this
 * address and to type the code only their agent shows. So this mail alone
 * never finishes a claim.
 *
 * It has a sender of its own, apart from the account mail, so a complaint
 * about it does not count against that. It goes through `sendEmail`, which
 * adds the unsubscribe header and skips an address that bounced or
 * complained. How often it goes out is the caller's count
 * (`takeMailSlot`), in place of the once-ever check on address and subject.
 */

const CLAIM_MAIL_FROM = "OneCLI <claim@onecli.sh>";
const CLAIM_MAIL_REPLY_TO = "team@onecli.sh";

/** Sends the claim mail. Answers whether the provider took it. */
export const sendClaimMail = async (recipientEmail: string): Promise<boolean> =>
  (await sendEmail({
    from: CLAIM_MAIL_FROM,
    replyTo: CLAIM_MAIL_REPLY_TO,
    to: recipientEmail,
    subject: "An AI agent set up OneCLI for you",
    text: [
      "An AI agent says it set up OneCLI for you, so that it can use your apps without holding your keys.",
      "",
      "If you asked an agent to do this, open the page below, sign in with this email address, and enter the code your agent shows you:",
      "",
      `${appOrigin()}/claim`,
      "",
      "Nothing is connected until you do. If you did not ask for this, ignore this email: the request ends by itself in 7 days.",
      "",
      "OneCLI · onecli.sh",
    ].join("\n"),
    skipDuplicateCheck: true,
  })) !== null;

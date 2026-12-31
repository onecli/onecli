import type { ClaimedAs, SignupClaim } from "@/lib/api/v2-signups";
import { dateLabel } from "@/lib/screens/dates";
import { sessionKind } from "@/lib/screens/sessions/session-words";

/** Over the code: the person holds it against the one their agent shows,
 *  since a link someone else sent shows another code. The first thing on
 *  the card. */
export const CODE_QUESTION = "Does your agent show this code?";

/**
 * Under it: what to do when it is not theirs. Anyone can make a sign-up
 * and send a person its link, and the machine behind it would then act in
 * that person's account, so this is also the page's one warning.
 */
export const CODE_NOT_YOURS =
  "Not the same, or you didn’t ask for this? Close this page.";

/** The fold that holds what the agent says of itself, closed at first. */
export const DETAILS_LABEL = "Request details";

/** Under the device's and the agent's names, in the fold: nothing checked
 *  them. */
export const NAMES_NOTE = "The agent chose these names.";

/** For a typed code that finds no sign-up, whatever the reason. */
export const NO_SUCH_CODE =
  "No sign-up for your address is waiting under that code. Check it against the one your agent shows, or ask the agent to run onecli signup again.";

/** Before the code field, for a person who came by the mailed link. */
export const SIGN_IN_FOR_CODE =
  "Sign in with the address our mail was sent to. Then enter the code your agent shows.";

/**
 * The switch, and what its off side means. Off, the key only starts agent
 * sessions, which is how an agent uses the person's services.
 */
export const MANAGE_LABEL = "Let it manage OneCLI as you";
export const MANAGE_NOTE = "Off: it can only use your services.";
export const MANAGE_USE_ONLY =
  "Off: your agent asked to only use your services.";

/** What the approved key may do, said once it is done. */
export const managesLine = (manages: boolean): string =>
  manages ? "It can manage OneCLI as you." : "It can only use your services.";

/** What the agent is called on the page: its own name, else "Your agent". */
export const agentLabel = (signup: Pick<SignupClaim, "name">): string =>
  signup.name ?? "Your agent";

/** The one line of what the agent becomes: "Muse runs on its own
 *  computer" for a machine, "on your computer" for a device. */
export const runsOnLine = (agent: string, as: ClaimedAs): string =>
  as === "machine"
    ? `${agent} runs on its own computer`
    : `${agent} runs on your computer`;

/** The choice that is always offered, beside the person's vaults. */
export const newVaultLabel = (signup: Pick<SignupClaim, "name">): string =>
  `New vault for ${signup.name ?? "your agent"}`;

/** The Advanced fold's switch: whose computer the agent runs on. */
export const COMPUTER_WORDS: Record<ClaimedAs, string> = {
  machine: "Its own computer",
  device: "My computer",
};

/** Said once it is done, by what the agent became. */
export const claimedAsLine = (as: ClaimedAs): string =>
  as === "machine"
    ? "is now a machine of the vault."
    : "is now one of your devices.";

/**
 * Which agent it says it is: its name where this build knows it ("Claude
 * Code"), else the label as sent. The agent's own word, shown as text.
 */
export const agentKind = (kind: string): string =>
  sessionKind(kind)?.label ?? kind;

/**
 * A claim the API refused because the sign-up is bound to another address
 * than the one signed in, or to one the sign-in never confirmed. The
 * address is the masked one the sign-up itself shows.
 */
export const boundElsewhere = (email: string): string =>
  `This sign-up is for ${email}. Sign in with that address, or ask your agent to change it. An address you have not confirmed does not count.`;

/** "g***@example.com approved it on 15 Dec 2026.", with what is known. */
export const claimedLine = (
  signup: Pick<SignupClaim, "claimedBy" | "claimedAt">,
): string => {
  const day = signup.claimedAt ? dateLabel(signup.claimedAt) : "";
  const who = signup.claimedBy ?? "Someone";
  return day ? `${who} approved it on ${day}.` : `${who} approved it.`;
};

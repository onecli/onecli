import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../types";
import {
  SIGNUP_COMPUTERS,
  changeSignup,
  claimSignup,
  deleteSignup,
  getSignup,
  lookUpSignup,
  replaceSignupKey,
  startSignup,
  verifySignupCode,
} from "../../services/agent-signup-service";
import type {
  SignupClaimView,
  SignupView,
} from "../../services/agent-signup-service";
import { getSessionProvider } from "../../providers";
import { buildCapability } from "../build-capabilities";
import { clientAddress } from "../client-address";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { appOrigin } from "../public-origins";
import { sessionProvesEmail } from "../identity-conflict";
import { iso, sessionLabelSchema, sessionNameSchema } from "./agent-sessions";
import {
  IDENTITY_KINDS,
  MAX_IDENTITY_NAME_LENGTH,
} from "../../services/identity-service";
import { signupCallerOf } from "./caller";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";
import {
  foreignPageRefusal,
  fromForeignPage,
  neverStored,
  noSignInThrottle,
  withBefore,
} from "./route-guards";

/**
 * `/v2/signups`: an agent with no account makes an unclaimed account, and a
 * person claims it.
 *
 * The sign-up takes no credential: the agent has none yet. The agent says
 * whose computer it runs on. It answers with a key that only starts agent
 * sessions (a device key for its person's computer, an auth key for its
 * own), in an organization nobody can sign in to and that reaches the Test
 * key's host alone. The agent then reads, changes and deletes its sign-up
 * with that key (`/v2/signups/me`). Every build takes sign-ups.
 *
 * A person claims at the dashboard, signed in: no key reaches those calls.
 * The claim makes their device, or a machine on a vault they manage, in
 * their own organization. It gives the agent nothing that approving
 * `onecli login`, or making a machine and its key, would not.
 *
 * Two things prove a claim. The link the agent hands over carries a token
 * (`claimUrl`, in its fragment, so it is in no server's log). The link
 * OneCLI mails carries none: the person signs in as the mailed address and
 * types the code only their agent shows. The token and the code reach this
 * API in a body, never in a path or a query.
 */

/** The most services one sign-up may ask for. */
export const MAX_ASKED_SERVICES = 20;

const askedNameSchema = z.string().trim().min(1).max(253).openapi({
  description:
    "An app id of the catalogue (github) or a host (api.stripe.com). A host is kept without its port. Never a display name.",
  example: "github",
});

const askedServicesSchema = z
  .array(askedNameSchema)
  .max(MAX_ASKED_SERVICES)
  .openapi({
    description:
      "What you need your person to connect: app ids of the catalogue, or hosts. At most 20. A name that is neither comes back under unknownServices and never fails the call.",
  });

const boundEmailSchema = z.email().trim().toLowerCase().max(254).openapi({
  description:
    "Your person's address, only if they gave it to you. Then only a sign-in with this address can claim, and OneCLI sends it one mail. Never guess it.",
  example: "person@example.com",
});

const SIGNUP_STATUSES = ["unclaimed", "claimed"] as const;

const computerSchema = z.enum(SIGNUP_COMPUTERS).openapi({
  description:
    "Whose computer you run on. person: your person's (their laptop): you become their device, with a device key. agent: your own (a chat app's machine, a server, CI): you become a machine on one vault, with an auth key that has no end while it is used and stops after 90 days unused.",
});

const identityKindSchema = z.enum(IDENTITY_KINDS);

const signupIdentitySchema = z
  .object({
    id: z.string(),
    kind: identityKindSchema.openapi({
      description: "device: a person's device. machine: a vault's machine.",
    }),
    name: z.string(),
  })
  .openapi("SignupIdentity", {
    description:
      "What your key belongs to now. It changes at the claim: never keep it in a script.",
  });
const SERVICE_KINDS = ["app", "host"] as const;
const MAIL_RESULTS = ["sent", "not_sent", "none"] as const;

export const signupAskedServiceSchema = z
  .object({
    name: z.string().openapi({
      description: "The app id of the catalogue, or the host.",
    }),
    kind: z.enum(SERVICE_KINDS).openapi({
      description:
        "app: an app of the catalogue. host: a bare host, to be shown as that host.",
    }),
  })
  .openapi("SignupAskedService");

export const signupServiceSchema = z
  .object({
    ...signupAskedServiceSchema.shape,
    label: z.string().openapi({
      description:
        "What a person calls it: the app's name (Gmail), or the host. Use it in a message to your person.",
    }),
    state: z.enum(["asked", "connected"]).openapi({
      description:
        "connected: the vault this sign-up works in has it now. asked: not yet.",
    }),
  })
  .openapi("SignupService");

export const signupUnknownServiceSchema = z
  .object({
    name: z.string().openapi({ description: "The name as you gave it." }),
    closest: z.array(z.string()).openapi({
      description: "Up to 3 app ids of the catalogue that are close to it.",
    }),
  })
  .openapi("SignupUnknownService");

const mailSchema = z.enum(MAIL_RESULTS).openapi({
  description:
    "sent: OneCLI mailed your person a link, and the page behind it asks for the code, so always show the code. not_sent: no mail went out (this server sends none, a limit was reached, or the address takes none): hand the link over yourself. none: you gave no address.",
});

const unknownServicesSchema = z.array(signupUnknownServiceSchema).openapi({
  description:
    "The names that are no app of the catalogue and no host. They are not kept.",
});

const signupShape = {
  id: z.string(),
  status: z.enum(SIGNUP_STATUSES).openapi({
    description:
      "unclaimed: no person has claimed it. Your key starts agent sessions that reach the Test key's host only. claimed: a person approved you into their organization, and your key works there.",
  }),
  computer: computerSchema,
  claimedAs: identityKindSchema.nullable().openapi({
    description:
      "What the claim made of you: device or machine. null before the claim.",
  }),
  replaceKey: z.boolean().openapi({
    description:
      "true: your person picked the other kind on the claim page. Call POST /v2/signups/me/key, store the key it answers and drop this one (onecli does it by itself). Until then this key reads your sign-up and fetches that key, and nothing else.",
  }),
  expiresAt: z.string().nullable().openapi({
    description:
      "ISO 8601. While unclaimed: when the account is deleted. null once claimed.",
  }),
  openedAt: z.string().nullable().openapi({
    description: "ISO 8601. When the claim page was first opened. null: never.",
  }),
  claimedAt: z.string().nullable().openapi({ description: "ISO 8601." }),
  claimedBy: z.string().nullable().openapi({
    description:
      "Who claimed, masked (g***@example.com). Tell your person if it is not them.",
  }),
  manages: z.boolean().openapi({
    description:
      "true: your key may manage OneCLI as the person who claimed. false: it only starts agent sessions. Always false for a machine.",
  }),
  organizationId: z.string().openapi({
    description: "The organization your key works in now.",
  }),
  vaultId: z.string().openapi({
    description:
      "The vault to start agent sessions on now. It changes at the claim: never keep it in a script.",
  }),
  identity: signupIdentitySchema,
  email: z.string().nullable().openapi({
    description:
      "The address the claim is bound to, masked. null: any signed-in person may claim, and after the claim.",
  }),
  services: z.array(signupServiceSchema).openapi({
    description: "What you asked for, each asked or connected.",
  }),
};

export const signupSchema = z.object(signupShape).openapi("Signup");

const keySchema = z.string().openapi({
  description:
    "Your key: oc_device_... on your person's computer, oc_auth_... on your own. Shown here once. Store it now (onecli does) and never print it: it cannot be read again.",
  example: "oc_auth_exampleexampl_example",
});

// Its own object, not the sign-up by reference: the OpenAPI file then names
// this schema as the place of `key` and `claimUrl`, and the check on where
// a secret may appear can allow them by that exact place.
export const startedSignupSchema = z
  .object({
    ...signupShape,
    key: keySchema,
    claimUrl: z.string().openapi({
      description:
        "The link for your person. Shown here once. Whoever opens it and signs in can approve you into their own organization, so give it to your person only, and never put it in a log.",
    }),
    code: z.string().openapi({
      description:
        "Always show this to your person, next to the link. The page shows it for them to compare, and asks for it when they came by mail. 8 letters in two groups of four.",
      example: "KTRM-DQWX",
    }),
    unknownServices: unknownServicesSchema,
    mail: mailSchema,
  })
  .openapi("StartedSignup");

export const changedSignupSchema = z
  .object({
    ...signupShape,
    unknownServices: unknownServicesSchema,
    mail: mailSchema,
  })
  .openapi("ChangedSignup");

export const startSignupBodySchema = z
  .object({
    computer: computerSchema,
    name: sessionNameSchema.optional().openapi({
      description:
        "What you are called, 1 to 64 characters, with no control or invisible characters. Your person sees it as your own words. Unset: the server picks one.",
      example: "release-bot",
    }),
    kind: sessionLabelSchema.optional().openapi({
      description:
        "Which agent you are: a short lowercase label such as claude, codex or cursor. It never decides access.",
      example: "claude",
    }),
    services: askedServicesSchema.optional(),
    email: boundEmailSchema.optional(),
    useOnly: z.boolean().optional().openapi({
      description:
        "Only with computer person. true: after the claim your key still only starts agent sessions. Unset or false: your person may let it manage OneCLI as them, which is their choice on the claim page.",
    }),
  })
  .strict()
  .refine((body) => !(body.useOnly && body.computer === "agent"), {
    message: "useOnly is for computer person: a machine never manages.",
    path: ["useOnly"],
  })
  .openapi("StartSignup");

export const changeSignupBodySchema = z
  .object({
    services: askedServicesSchema.optional(),
    email: boundEmailSchema.nullable().optional().openapi({
      description:
        "A new address gets the one mail. null: the claim is bound to no address.",
    }),
  })
  .strict()
  .openapi("ChangeSignup");

const claimTokenSchema = z.string().min(1).max(200).openapi({
  description: "The token in the fragment of the link the agent handed over.",
});

const codeSchema = z.string().trim().min(1).max(32).openapi({
  description: "The code the agent showed, with or without its dash.",
  example: "KTRM-DQWX",
});

export const lookUpSignupBodySchema = z
  .object({ claimToken: claimTokenSchema })
  .strict()
  .openapi("LookUpSignup");

export const verifySignupBodySchema = z
  .object({ code: codeSchema })
  .strict()
  .openapi("VerifySignup");

const claimVaultSchema = z
  .union([
    z.object({ id: z.string().min(1).max(64) }).strict(),
    z.object({ new: z.literal(true) }).strict(),
  ])
  .openapi("ClaimVault", {
    description:
      "{ id }: a vault you can use, and for a machine one you manage. { new: true }: a new vault named after the agent, which you manage.",
  });

export const claimSignupBodySchema = z
  .object({
    claimToken: claimTokenSchema.optional(),
    code: codeSchema.optional(),
    as: identityKindSchema.openapi({
      description:
        "What the agent becomes. device: your device, as onecli login makes, reaching what you can use. machine: a machine on the vault, reaching that vault only, which works on if you leave. The agent said which it is (computer): the other one makes it swap its key once.",
    }),
    vault: claimVaultSchema,
    name: z
      .string()
      .trim()
      .min(1)
      .max(MAX_IDENTITY_NAME_LENGTH)
      .optional()
      .openapi({
        description:
          "A machine's name. Unset: the agent's. A name the vault has gets the next free number.",
      }),
    manage: z.boolean().optional().openapi({
      description:
        "A device only. true: the agent's key may manage OneCLI as you, as a key from onecli login may. Unset, false, or a sign-up that asked for use only: it only starts agent sessions.",
    }),
  })
  .strict()
  .refine(
    (body) => (body.claimToken === undefined) !== (body.code === undefined),
    {
      message: "Send exactly one of claimToken and code.",
      path: ["claimToken"],
    },
  )
  .refine((body) => !(body.manage && body.as === "machine"), {
    message: "manage is for a device: a machine never manages.",
    path: ["manage"],
  })
  .refine((body) => !(body.name !== undefined && body.as === "device"), {
    message: "name is for a machine: a device keeps the agent's name.",
    path: ["name"],
  })
  .openapi("ClaimSignup", {
    description:
      "Send exactly one of claimToken (you opened the agent's link) and code (you came by the mailed link).",
  });

export const signupClaimSchema = z
  .object({
    id: z.string(),
    status: z.enum(SIGNUP_STATUSES),
    computer: computerSchema,
    name: z.string().nullable().openapi({
      description:
        "What the agent calls itself, in its own words: nothing checked it. null: it gave none.",
    }),
    kind: z.string().nullable().openapi({
      description:
        "Which agent it says it is, in its own words. null: it did not say.",
    }),
    useOnly: z.boolean().openapi({
      description: "true: the agent asked for a key that only uses.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. When the link stops. null once claimed.",
    }),
    code: z.string().openapi({
      description:
        "The code to compare with the one the agent printed. 8 letters in two groups of four.",
      example: "KTRM-DQWX",
    }),
    email: z.string().nullable().openapi({
      description:
        "The address the claim is bound to, masked. null: any signed-in person may claim.",
    }),
    services: z.array(signupAskedServiceSchema).openapi({
      description: "What the agent asked for.",
    }),
    claimedAt: z.string().nullable().openapi({ description: "ISO 8601." }),
    claimedBy: z.string().nullable().openapi({
      description: "Who claimed, masked. null: not claimed.",
    }),
  })
  .openapi("SignupClaim");

export const claimedSignupSchema = z
  .object({
    id: z.string(),
    status: z.literal("claimed"),
    organizationId: z.string(),
    vaultId: z.string(),
    claimedAs: identityKindSchema,
    identity: signupIdentitySchema.openapi({
      description:
        "The device or machine made for the agent: your device, or a machine on the vault.",
    }),
    manages: z.boolean(),
    replaceKey: z.boolean().openapi({
      description:
        "true: you picked the other kind than the agent said. It swaps its key by itself the next time it looks.",
    }),
    services: z.array(signupServiceSchema).openapi({
      description: "What the agent asked for, each asked or connected.",
    }),
  })
  .openapi("ClaimedSignup");

export const signupKeySchema = z
  .object({ key: keySchema })
  .openapi("SignupKey");

/** The sign-up as its own key reads it. */
export type Signup = z.infer<typeof signupSchema>;
/** What the claim page shows of a sign-up. */
export type SignupClaim = z.infer<typeof signupClaimSchema>;
/** What a claim answers. */
export type ClaimedSignup = z.infer<typeof claimedSignupSchema>;

/** A signed-in person only, with no vault named in a header. */
const PERSON_AUTH = { requireWorkspace: false, keys: false } as const;

/**
 * A signed-in person only, who may name no organization. For the code a
 * person types on the claim page, before they have picked where to claim:
 * that page has no organization in its address, and the hosted build gives
 * a call that names none no default.
 */
const PERSON_ALONE_AUTH = {
  ...PERSON_AUTH,
  requireOrganization: false,
} as const;

const NOT_HERE = errorJson("This key made no sign-up.");
const NO_PEPPER = errorJson(
  "This server cannot make a key: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
);
const ALREADY_CLAIMED = errorJson(
  "The sign-up is claimed: it can no longer be changed or deleted here.",
);

const jsonBody = <S extends z.ZodType>(schema: S) => ({
  required: true,
  content: { "application/json": { schema } },
});

const json = <S extends z.ZodType>(description: string, schema: S) => ({
  description,
  content: { "application/json": { schema } },
});

export const startSignupRoute = v2Route({
  method: "post",
  path: "/signups",
  auth: "none",
  // The answer holds a key and a link, shown once.
  idempotency: "refuse",
  summary: "Sign up as an agent",
  description:
    "For an agent with no account and no person at hand. Say whose computer you run on (computer). Makes an unclaimed account: an organization nobody can sign in to, with one vault and the Test key. Your key starts agent sessions there and manages nothing, and those sessions reach the Test key's host only: every other call answers 403 claim_required. Give your person claimUrl and code. When they claim, the same key works in their organization. Unclaimed, the account is deleted after 7 days. At most 20 an hour from one address.",
  request: { body: jsonBody(startSignupBodySchema) },
  responses: {
    201: json(
      "The sign-up, with its key and its link shown once.",
      startedSignupSchema,
    ),
    429: errorJson(
      "Too many sign-ups from this address in an hour, or too many unclaimed accounts in all. The message says how long to wait, and so does Retry-After. With a person at hand, onecli login needs no sign-up.",
    ),
    503: errorJson(
      "This server cannot make a key (its CREDENTIAL_PEPPER_SECRET setting is missing or too short), or the account could not be set up. Nothing was kept: try again.",
    ),
  },
});

export const getMySignupRoute = v2Route({
  method: "get",
  path: "/signups/me",
  auth: "signupKey",
  summary: "Read your sign-up",
  description:
    "With the key the sign-up gave you. Says whether a person has opened the link or claimed, what you became and where your key works now, whether your key must be swapped (replaceKey), and each service you asked for as asked or connected. Works before and after the claim.",
  responses: {
    200: json("Your sign-up.", signupSchema),
    404: NOT_HERE,
  },
});

export const changeMySignupRoute = v2Route({
  method: "patch",
  path: "/signups/me",
  auth: "signupKey",
  summary: "Change your sign-up",
  description:
    "While unclaimed. services replaces what you asked for. email binds the claim to another address, which gets the one mail, or to none (null).",
  request: { body: jsonBody(changeSignupBodySchema) },
  responses: {
    200: json("Your sign-up, changed.", changedSignupSchema),
    404: NOT_HERE,
    409: ALREADY_CLAIMED,
  },
});

export const deleteMySignupRoute = v2Route({
  method: "delete",
  path: "/signups/me",
  auth: "signupKey",
  summary: "Delete your sign-up",
  description:
    "While unclaimed. Deletes the unclaimed account with everything in it. Your key and the link stop at once.",
  responses: {
    204: { description: "Deleted." },
    404: NOT_HERE,
    409: ALREADY_CLAIMED,
  },
});

export const replaceSignupKeyRoute = v2Route({
  method: "post",
  path: "/signups/me/key",
  auth: "signupKey",
  // The answer holds a key, shown once.
  idempotency: "refuse",
  summary: "Fetch your replacement key",
  description:
    "Only when GET /v2/signups/me says replaceKey: your person made you the other kind than you said. Answers your new key once, of that kind, and your old key stops. Store the new key and drop the old one at once (onecli does both). A second call is 409: the first one's key is the one to keep.",
  responses: {
    201: json("Your new key, shown once.", signupKeySchema),
    404: errorJson(
      "This key made no sign-up, or the key made for you is gone (your person signed it out or deleted it).",
    ),
    409: errorJson("Nothing to replace: keep the key you have."),
  },
});

export const lookUpSignupRoute = v2Route({
  method: "post",
  path: "/signups/lookup",
  auth: "none",
  idempotency: "refuse",
  summary: "Look up a sign-up by its claim link",
  description:
    "For the claim page, before any sign-in: shows which agent asks, for what, and the code to compare. Marks the link as opened. It changes nothing else: only a signed-in person's claim does.",
  request: { body: jsonBody(lookUpSignupBodySchema) },
  responses: {
    200: json("The sign-up the link names.", signupClaimSchema),
    404: errorJson("Not a live claim link."),
    429: errorJson("Too many calls from this address. See Retry-After."),
    503: NO_PEPPER,
  },
});

export const verifySignupRoute = v2Route({
  method: "post",
  path: "/signups/verify",
  auth: "user",
  authOptions: PERSON_ALONE_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Look up a sign-up by its code",
  description:
    "For a signed-in person who came by the mailed link. Finds the unclaimed sign-up that is bound to their address and has this code. It needs no organization: the person picks one when they claim. A wrong code counts: 5 in 15 minutes lock the person's code field for 15 minutes. A sign-in only: a key is answered 403, whatever it may do.",
  request: { body: jsonBody(verifySignupBodySchema) },
  responses: {
    200: json("The sign-up the code names.", signupClaimSchema),
    404: errorJson("Not a live code for your address."),
    429: errorJson("Too many wrong codes. See Retry-After."),
    503: NO_PEPPER,
  },
});

export const claimSignupRoute = v2Route({
  method: "post",
  path: "/signups/{id}/claim",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Claim a sign-up",
  description:
    "For a signed-in person. Approves the agent into the organization of this call, as your device (as approving onecli login does) or as a machine on a vault you manage. The kind the agent said keeps its key. The other kind makes the agent swap its key once. The unclaimed account is deleted. Once: a second claim is 404. A sign-in only: a key is answered 403, whatever it may do.",
  request: {
    params: idParams("The sign-up's id."),
    body: jsonBody(claimSignupBodySchema),
  },
  responses: {
    200: json("Claimed.", claimedSignupSchema),
    403: errorJson(
      "The sign-up is bound to an address that is not the one you signed in with, or that your sign-in did not prove is yours: the message names it, masked, and details say field email, issue bound_elsewhere. Or, for a machine, you can use the vault and do not manage it.",
    ),
    404: errorJson(
      "Not a live claim link or code, or no such vault that you can use.",
    ),
    429: errorJson("Too many wrong codes. See Retry-After."),
    503: NO_PEPPER,
  },
});

/** This server cannot hash, so it can check no link and no code. */
const noPepperRefusal = (c: Context) =>
  errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);

/**
 * Whether the caller's sign-in proved the address it carries. A sign-up
 * bound to an address is claimed by that proof, never by a sign-in that
 * only names the address. A server that runs its own sign-in sends no mail
 * and proves no address: there an address is the account registered under
 * it, and that is what a bound sign-up names.
 */
const provesItsEmail = async (c: Context<ApiEnv>): Promise<boolean> => {
  if (buildCapability("localSignIn")) return true;
  const session = await getSessionProvider().getSession(c.req.raw);
  return session !== null && (await sessionProvesEmail(session));
};

/** The sign-up as its key reads it. Built field by field: never a secret. */
const toWire = (signup: SignupView): Signup => ({
  id: signup.id,
  status: signup.status,
  computer: signup.computer,
  claimedAs: signup.claimedAs,
  replaceKey: signup.replaceKey,
  expiresAt: iso(signup.expiresAt),
  openedAt: iso(signup.openedAt),
  claimedAt: iso(signup.claimedAt),
  claimedBy: signup.claimedBy,
  manages: signup.manages,
  organizationId: signup.organizationId,
  vaultId: signup.vaultId,
  identity: signup.identity,
  email: signup.email,
  services: signup.services,
});

/** What the claim page shows. Built field by field: never a token. */
const toClaimWire = (signup: SignupClaimView): SignupClaim => ({
  id: signup.id,
  status: signup.status,
  computer: signup.computer,
  name: signup.name,
  kind: signup.kind,
  useOnly: signup.useOnly,
  createdAt: signup.createdAt.toISOString(),
  expiresAt: iso(signup.expiresAt),
  code: signup.code,
  email: signup.email,
  services: signup.services,
  claimedAt: iso(signup.claimedAt),
  claimedBy: signup.claimedBy,
});

const waitOf = (retryAfterSeconds: number): string => {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return minutes === 1 ? "1 minute" : `${String(minutes)} minutes`;
};

/** A person's code field is locked: how long, and nothing about a code. */
const lockedRefusal = (c: Context, retryAfterSeconds: number) => {
  c.header("Retry-After", String(retryAfterSeconds));
  return errorResponse(
    c,
    "rate_limited",
    `Too many wrong codes. Try again in ${waitOf(retryAfterSeconds)}.`,
  );
};

/** Mounts `/signups` on the `/v2` app. */
export const registerSignupRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(withBefore(startSignupRoute, noSignInThrottle), async (c) => {
    const body = c.req.valid("json");
    if (!canHashCredentials()) return noPepperRefusal(c);
    const result = await startSignup({
      computer: body.computer,
      name: body.name,
      kind: body.kind,
      services: body.services,
      email: body.email,
      useOnly: body.useOnly,
      address: clientAddress(c),
    });
    if (result.kind === "rate_limited") {
      c.header("Retry-After", String(result.retryAfterSeconds));
      const wait = waitOf(result.retryAfterSeconds);
      return errorResponse(
        c,
        "rate_limited",
        `${
          result.ceiling
            ? "OneCLI takes no new agent sign-ups right now."
            : "Too many sign-ups from this address."
        } Try again in ${wait}. With a person at hand, run onecli login: that needs no sign-up.`,
      );
    }
    if (result.kind === "unavailable") {
      return errorResponse(
        c,
        "unavailable",
        "The account could not be set up. Nothing was kept: try again.",
      );
    }
    const { signup, key, claimToken, code, unknownServices, mail } =
      result.started;
    neverStored(c);
    return c.json(
      {
        ...toWire(signup),
        key,
        // In the fragment: a browser sends it to no server, so it is in no
        // access log. The page reads it and posts it in a body.
        claimUrl: `${appOrigin()}/claim#${claimToken}`,
        code,
        unknownServices,
        mail,
      },
      201,
    );
  });

  app.openapi(getMySignupRoute, async (c) =>
    c.json(toWire(await getSignup(signupCallerOf(c))), 200),
  );

  app.openapi(changeMySignupRoute, async (c) => {
    const body = c.req.valid("json");
    const { signup, unknownServices, mail } = await changeSignup(
      signupCallerOf(c),
      {
        services: body.services,
        email: body.email,
        address: clientAddress(c),
      },
    );
    return c.json({ ...toWire(signup), unknownServices, mail }, 200);
  });

  app.openapi(deleteMySignupRoute, async (c) => {
    await deleteSignup(signupCallerOf(c));
    return c.body(null, 204);
  });

  app.openapi(replaceSignupKeyRoute, async (c) => {
    if (!canHashCredentials()) return noPepperRefusal(c);
    const { key } = await replaceSignupKey(signupCallerOf(c));
    neverStored(c);
    return c.json({ key }, 201);
  });

  app.openapi(withBefore(lookUpSignupRoute, noSignInThrottle), async (c) => {
    const { claimToken } = c.req.valid("json");
    if (!canHashCredentials()) return noPepperRefusal(c);
    const signup = await lookUpSignup(claimToken);
    if (!signup) {
      return errorResponse(c, "not_found", "Not a live claim link.");
    }
    neverStored(c);
    return c.json(toClaimWire(signup), 200);
  });

  app.openapi(verifySignupRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { code } = c.req.valid("json");
    if (!canHashCredentials()) return noPepperRefusal(c);
    // The person alone when the call named no organization.
    const { userId, userEmail } = c.get("unscopedPerson") ?? c.get("auth");
    const result = await verifySignupCode(
      { userId, userEmail, provesEmail: await provesItsEmail(c) },
      code,
    );
    if (result.kind === "locked") {
      return lockedRefusal(c, result.retryAfterSeconds);
    }
    if (result.kind === "wrong") {
      return errorResponse(
        c,
        "not_found",
        "Not a live code for the address you signed in with. Check the code your agent shows, and that you signed in with the address the mail came to.",
      );
    }
    neverStored(c);
    return c.json(toClaimWire(result.value), 200);
  });

  app.openapi(claimSignupRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (!canHashCredentials()) return noPepperRefusal(c);
    const result = await claimSignup(
      { ...c.get("auth"), provesEmail: await provesItsEmail(c) },
      id,
      { claimToken: body.claimToken, code: body.code },
      {
        as: body.as,
        vault: body.vault,
        name: body.name,
        manage: body.manage ?? false,
      },
    );
    switch (result.kind) {
      case "locked":
        return lockedRefusal(c, result.retryAfterSeconds);
      case "wrong":
        return errorResponse(
          c,
          "not_found",
          "Not a live claim link or code. The agent can show them again with onecli status.",
        );
      case "bound": {
        const message = `This sign-up is for ${result.email}. Sign in with that address to claim it. An address you have not confirmed does not count.`;
        // The one 403 a client words by the sign-up's own address.
        return errorResponse(c, "forbidden", message, [
          { field: "email", issue: "bound_elsewhere", message },
        ]);
      }
      case "claimed":
        return c.json({ ...result.claimed, status: "claimed" as const }, 200);
    }
  });
};

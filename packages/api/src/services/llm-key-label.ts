import { z } from "zod";
import { jwtPayloadOf } from "../lib/jwt-payload";
import { logger } from "../lib/logger";
import {
  detectAnthropicAuthMode,
  parseOpenaiOAuthJson,
} from "../validations/secret";

/**
 * What a new LLM key's default name says after its kind, so two keys of
 * one kind tell apart at a glance (`llmKeyName`): the account a
 * subscription signs in as, "Claude account (ada@example.com)", and the
 * organization an Anthropic API key belongs to, "Anthropic API key
 * (Acme)". Read once, when a key is made without a name.
 *
 * Anthropic is asked with the key itself, at its own host only: its
 * profile for a subscription's token, its organization for an API key. A
 * ChatGPT sign-in carries its email in the id token it came with, so
 * OpenAI is never asked. An OpenAI API key has no such word.
 *
 * Nothing learned is null, and the name is the kind alone: the provider
 * is slow, down or out of reach (a self-host with locked egress), refuses
 * the key, or the token may not read its profile (a `claude setup-token`
 * token). Never the value: a name is listed to the vault's people and
 * agent sessions, and written to the audit log.
 */

/** Longer than this, a provider's word is cut. */
const MAX_LABEL_LENGTH = 100;

const TIMEOUT_MS = 3_000;

const ANTHROPIC = {
  profileUrl: "https://api.anthropic.com/api/oauth/profile",
  organizationUrl: "https://api.anthropic.com/v1/organizations/me",
} as const;

const profileSchema = z.object({ account: z.object({ email: z.string() }) });
const organizationSchema = z.object({ name: z.string() });

/**
 * A provider's word as a name can hold it: a run of spaces, control or
 * format characters reads as one space, then it is cut to fit. Null when
 * nothing is left.
 */
export const cleanLabel = (text: string): string | null => {
  const clean = text
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, MAX_LABEL_LENGTH)
    .trimEnd();
  return clean || null;
};

/** Anthropic's answer at `url`, read as `schema`, or null. */
const askAnthropic = async <T>(
  url: string,
  headers: Record<string, string>,
  schema: z.ZodType<T>,
): Promise<T | null> => {
  try {
    const res = await fetch(url, {
      headers,
      // The key goes to this address only.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.info({ status: res.status }, "llm key label: no answer");
      return null;
    }
    const parsed = schema.safeParse(await res.json().catch(() => null));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    logger.info(
      { reason: error instanceof Error ? error.name : "unknown" },
      "llm key label: provider unreachable",
    );
    return null;
  }
};

const anthropicLabel = async (key: string): Promise<string | null> => {
  const mode = detectAnthropicAuthMode(key);
  // Not a key Anthropic would take: nothing is sent.
  if (mode === null) return null;
  if (mode === "oauth") {
    const profile = await askAnthropic(
      ANTHROPIC.profileUrl,
      {
        Authorization: `Bearer ${key}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      profileSchema,
    );
    return profile?.account.email ?? null;
  }
  const organization = await askAnthropic(
    ANTHROPIC.organizationUrl,
    { "x-api-key": key, "anthropic-version": "2023-06-01" },
    organizationSchema,
  );
  return organization?.name ?? null;
};

/** The email in a ChatGPT sign-in's id token. An API key has none. */
const openaiLabel = (value: string): string | null => {
  // The parser checks the two tokens it needs, not this one: whatever it
  // holds, `jwtPayloadOf` reads it or answers null.
  const email = jwtPayloadOf(
    parseOpenaiOAuthJson(value)?.tokens.id_token,
  )?.email;
  return typeof email === "string" ? email : null;
};

/** What `llmKeyName` adds after the key's kind, or null. Never throws. */
export const llmKeyLabel = async (
  provider: "anthropic" | "openai",
  value: string,
): Promise<string | null> => {
  const key = value.trim();
  const label =
    provider === "anthropic" ? await anthropicLabel(key) : openaiLabel(key);
  return label === null ? null : cleanLabel(label);
};

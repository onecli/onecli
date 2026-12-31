import { z } from "zod";

const payloadSchema = z.record(z.string(), z.unknown());

/**
 * A JWT's payload, unverified. For what a token says about itself only,
 * never for whether to trust it: the ChatGPT sign-in reads its account id
 * from an id token OpenAI handed it over TLS, and a ChatGPT key's default
 * name reads the account's email from it (`llm-key-label.ts`). Never
 * throws: anything but a token whose payload is a JSON object is null.
 */
export const jwtPayloadOf = (jwt: unknown): Record<string, unknown> | null => {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    const result = payloadSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
};

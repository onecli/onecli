import { expect, vi } from "vitest";
import { z } from "zod";
import { BETTER_AUTH_BASE_PATH } from "../lib/better-auth-contract";

/**
 * A browser signing in with Google, for the pg proof suites that drive the
 * real identity library (`createOnpremAuth`) through the same `handler` the
 * server mounts: the redirect, the state check, the callback, the rows.
 *
 * Google is the only stand-in. Its token endpoint is answered here, and the
 * id token it returns is read by the library without a signature check (it
 * came straight from the endpoint over TLS), so a made-up one is honest.
 * Any other outbound call fails the test.
 */

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const SESSION_COOKIE = "better-auth.session_token";

/** Recognisable, so a stored copy cannot be mistaken for anything else. */
export const GOOGLE_ACCESS_TOKEN = "proof-access-token-must-not-be-stored";
export const GOOGLE_REFRESH_TOKEN = "proof-refresh-token-must-not-be-stored";

/** Who Google says is signing in. */
export interface GooglePerson {
  sub: string;
  email: string;
  /** Google's `email_verified`. Verified unless a case says otherwise. */
  emailVerified?: boolean;
}

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** An id token as Google's token endpoint returns it. */
const idTokenFor = ({ sub, email, emailVerified = true }: GooglePerson) =>
  [
    base64url({ alg: "RS256", kid: "proof", typ: "JWT" }),
    base64url({
      iss: "https://accounts.google.com",
      sub,
      email,
      email_verified: emailVerified,
      name: "Google Proof",
    }),
    "signature",
  ].join(".");

/**
 * Answers Google's token endpoint as `person` until `vi.unstubAllGlobals()`.
 * Returns the id token it hands out and every address the library called.
 */
export const stubGoogle = (person: GooglePerson) => {
  const idToken = idTokenFor(person);
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(url);
      if (url !== GOOGLE_TOKEN_ENDPOINT) {
        throw new Error(`unexpected outbound call in a proof suite: ${url}`);
      }
      return Response.json({
        access_token: GOOGLE_ACCESS_TOKEN,
        refresh_token: GOOGLE_REFRESH_TOKEN,
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email profile",
      });
    }),
  );
  return { idToken, calls };
};

/** The cookies a browser would hold, across several responses. */
export const cookieJar = () => {
  const cookies = new Map<string, string>();
  return {
    take: (response: Response) => {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(";")[0] ?? "";
        const at = pair.indexOf("=");
        const name = pair.slice(0, at);
        const value = pair.slice(at + 1);
        if (/max-age=0/i.test(line) || value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header: () =>
      [...cookies.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    has: (name: string) => cookies.has(name),
  };
};

export type CookieJar = ReturnType<typeof cookieJar>;

/** The one part of the identity layer a browser reaches. */
export interface AuthHandler {
  handler: (request: Request) => Promise<Response>;
}

/** The `/sign-in/social` and `/link-social` answer: where to send the browser. */
const startedTrip = z.object({ url: z.string() });

/**
 * A browser at `baseURL`. `auth` is read on every call, so a suite can build
 * its instance in `beforeAll` (or a fresh one per call).
 */
export const authBrowser = (auth: () => AuthHandler, baseURL: string) => {
  const call = async (
    jar: CookieJar,
    method: "GET" | "POST",
    path: string,
    body?: object,
  ): Promise<Response> => {
    const headers = new Headers({ origin: baseURL });
    const cookie = jar.header();
    if (cookie) headers.set("cookie", cookie);
    if (body) headers.set("content-type", "application/json");
    const response = await auth().handler(
      new Request(`${baseURL}${BETTER_AUTH_BASE_PATH}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    jar.take(response);
    return response;
  };

  /**
   * One whole trip through Google: start (sign-in or link), then the
   * callback Google would send the browser back to. Answers the callback's
   * response, a redirect either way.
   */
  const throughGoogle = async (
    jar: CookieJar,
    start: "/sign-in/social" | "/link-social",
  ): Promise<Response> => {
    const started = await call(jar, "POST", start, {
      provider: "google",
      callbackURL: "/",
    });
    expect(started.status).toBe(200);
    const { url } = startedTrip.parse(await started.json());
    const state = new URL(url).searchParams.get("state");
    expect(state).toBeTruthy();
    return call(
      jar,
      "GET",
      `/callback/google?code=proof-code&state=${encodeURIComponent(state ?? "")}`,
    );
  };

  return { call, throughGoogle };
};

/** The `?error=` a refused callback redirected with, or null. */
export const redirectError = (response: Response): string | null => {
  const location = response.headers.get("location");
  if (location === null) return null;
  return new URL(location, "http://redirect.invalid").searchParams.get("error");
};

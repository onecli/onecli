import { describe, expect, it } from "vitest";
import {
  appCallbackPath,
  vendorCallbackPath,
} from "@onecli/api/apps/oauth/groups";
import { OAUTH_CLIENT_GROUP_IDS } from "@onecli/api/apps/types";
import {
  orgAppSchema,
  orgAppSummarySchema,
} from "@onecli/api/lib/openapi/org-apps";
import { V2ApiError } from "@/lib/api/v2-client";
import type { OrgAppField } from "@/lib/api/v2-org-apps";
import {
  accountsWords,
  appCallbackUrl,
  appClient,
  callbackUrl,
  clientLine,
  clientWords,
  dependentCount,
  fieldsToSave,
  firstDraft,
  groupCallbackUrl,
  isChanged,
  missingFields,
  removeEffect,
  removeProblem,
  saveEffect,
  saveProblem,
  withoutSecrets,
} from "./org-app-words";

const PLANTED = "planted-client-secret-0123456789";

const field = (name: string, over: Partial<OrgAppField> = {}): OrgAppField => ({
  name,
  label: name,
  description: null,
  placeholder: null,
  isSecret: false,
  options: null,
  defaultValue: null,
  isOptional: false,
  ...over,
});

const CLIENT_ID = field("clientId");
const CLIENT_SECRET = field("clientSecret", { isSecret: true });
const ENVIRONMENT = field("environment", {
  options: [
    { id: "production", label: "Production", warning: null },
    { id: "sandbox", label: "Sandbox", warning: null },
  ],
  defaultValue: "production",
});
const FIELDS = [CLIENT_ID, CLIENT_SECRET];

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: [],
    requestId: "req-7",
  });

const facts = (
  configured: boolean,
  enabled: boolean,
  hasClientSecret: boolean,
  serverApp: boolean,
) => ({ configured, enabled, hasClientSecret, serverApp });

describe("what the own OAuth app screens may read", () => {
  // The screens draw what these answers hold. A new field would be a new
  // thing on the wire, so the lists are spelled out: `settings` holds the
  // settings that are not secret, and nothing here is a secret's text.
  it("one app's answer has exactly these fields", () => {
    expect(Object.keys(orgAppSchema.shape).sort()).toEqual([
      "configured",
      "dependents",
      "enabled",
      "hasClientSecret",
      "provider",
      "settings",
    ]);
  });

  it("a listed app has exactly these fields, none of them a saved setting", () => {
    expect(Object.keys(orgAppSummarySchema.shape).sort()).toEqual([
      "configured",
      "darkIcon",
      "enabled",
      "fields",
      "group",
      "hasClientSecret",
      "hint",
      "icon",
      "name",
      "provider",
      "serverApp",
    ]);
  });
});

describe("whose OAuth app is in use", () => {
  it("the organization's own, when it is saved, on and has its secret", () => {
    expect(appClient(facts(true, true, true, true))).toBe("own");
    expect(appClient(facts(true, true, true, false))).toBe("own");
  });

  it("saved but off, or saved with no secret, is not in use", () => {
    expect(appClient(facts(true, false, true, true))).toBe("own_off");
    expect(appClient(facts(true, false, false, false))).toBe("own_off");
    expect(appClient(facts(true, true, false, true))).toBe("own_no_secret");
  });

  it("nothing saved: the server's app when it has one, else none", () => {
    expect(appClient(facts(false, false, false, true))).toBe("server");
    expect(appClient(facts(false, false, false, false))).toBe("none");
  });

  it("says each in a few words", () => {
    expect(clientWords("own")).toBe("Your own app");
    expect(clientWords("own_off")).toBe("Your own app, turned off");
    expect(clientWords("own_no_secret")).toBe("Your own app, no secret saved");
    expect(clientWords("server")).toBe("OneCLI's app");
    expect(clientWords("none")).toBe("Needs setup");
  });

  it("says the line of an app's page", () => {
    expect(clientLine(facts(false, false, false, true), "GitHub")).toBe(
      "Sign-ins to GitHub use OneCLI's OAuth app unless you add your own.",
    );
    expect(clientLine(facts(false, false, false, false), "GitHub")).toBe(
      "Add your own OAuth app to connect GitHub.",
    );
    expect(clientLine(facts(true, true, true, false), "GitHub")).toBe(
      "Sign-ins to GitHub use your own OAuth app.",
    );
  });

  it("an own app that is not in use says what is used in its place", () => {
    expect(clientLine(facts(true, false, true, true), "GitHub")).toContain(
      "use OneCLI's",
    );
    expect(clientLine(facts(true, false, true, false), "GitHub")).toContain(
      "GitHub cannot connect",
    );
    expect(clientLine(facts(true, true, false, true), "GitHub")).toContain(
      "use OneCLI's",
    );
    expect(clientLine(facts(true, true, false, false), "GitHub")).toContain(
      "GitHub cannot connect",
    );
  });
});

describe("the form's first values", () => {
  it("takes the saved settings that are not secret", () => {
    expect(firstDraft(FIELDS, { clientId: "Iv1.abc" })).toEqual({
      clientId: "Iv1.abc",
      clientSecret: "",
    });
  });

  // The no-value test of the form: whatever an answer holds under a secret
  // field's name, the field starts empty.
  it("never fills a secret field, even from an answer that names it", () => {
    const draft = firstDraft(FIELDS, {
      clientId: "Iv1.abc",
      clientSecret: PLANTED,
    });
    expect(draft.clientSecret).toBe("");
    expect(JSON.stringify(draft)).not.toContain(PLANTED);
  });

  it("holds only the fields the app declares", () => {
    expect(firstDraft([CLIENT_ID], { clientId: "a", other: "b" })).toEqual({
      clientId: "a",
    });
  });

  it("starts a field with choices on its saved choice, else on its first one", () => {
    expect(firstDraft([ENVIRONMENT], { environment: "sandbox" })).toEqual({
      environment: "sandbox",
    });
    expect(firstDraft([ENVIRONMENT], {})).toEqual({
      environment: "production",
    });
    expect(firstDraft([ENVIRONMENT], { environment: "nowhere" })).toEqual({
      environment: "production",
    });
  });

  it("a field with choices and none to start from starts unpicked", () => {
    const bare = field("region", { options: ENVIRONMENT.options });
    expect(firstDraft([bare], {})).toEqual({ region: "" });
  });
});

describe("what is still to fill", () => {
  it("every field, on a new OAuth app", () => {
    expect(
      missingFields(FIELDS, { clientId: "", clientSecret: "" }, false).map(
        (each) => each.name,
      ),
    ).toEqual(["clientId", "clientSecret"]);
  });

  it("an optional field may stay empty", () => {
    const scopes = field("scopes", { isOptional: true });
    expect(
      missingFields([CLIENT_ID, scopes], { clientId: "id", scopes: "" }, false),
    ).toEqual([]);
  });

  it("blanks do not fill a field", () => {
    expect(
      missingFields(FIELDS, { clientId: "  ", clientSecret: " \n" }, false),
    ).toHaveLength(2);
  });

  it("the secret may stay empty once one is stored, the others may not", () => {
    expect(
      missingFields(FIELDS, { clientId: "a", clientSecret: "" }, true),
    ).toEqual([]);
    expect(
      missingFields(FIELDS, { clientId: "", clientSecret: "" }, true).map(
        (each) => each.name,
      ),
    ).toEqual(["clientId"]);
  });

  it("a field with choices is filled by its picked choice", () => {
    expect(missingFields([ENVIRONMENT], { environment: "" }, true)).toEqual([
      ENVIRONMENT,
    ]);
    expect(
      missingFields([ENVIRONMENT], { environment: "sandbox" }, true),
    ).toEqual([]);
  });
});

describe("what a save sends", () => {
  it("every declared field, the settings trimmed", () => {
    expect(
      fieldsToSave([...FIELDS, ENVIRONMENT], {
        clientId: "  Iv1.abc ",
        clientSecret: PLANTED,
        environment: "sandbox",
      }),
    ).toEqual({
      clientId: "Iv1.abc",
      clientSecret: PLANTED,
      environment: "sandbox",
    });
  });

  // Left out, not sent empty: the API keeps the stored secret.
  it("leaves an empty secret out of the body", () => {
    const body = fieldsToSave(FIELDS, { clientId: "a", clientSecret: "" });
    expect(body).toEqual({ clientId: "a" });
    expect("clientSecret" in body).toBe(false);
    expect(
      "clientSecret" in
        fieldsToSave(FIELDS, { clientId: "a", clientSecret: "   " }),
    ).toBe(false);
  });

  it("sends a secret as it was typed, its line breaks and spaces kept", () => {
    const pem = "-----BEGIN KEY-----\nabc \n-----END KEY-----\n";
    expect(
      fieldsToSave(FIELDS, { clientId: "a", clientSecret: pem }).clientSecret,
    ).toBe(pem);
  });

  it("sends nothing the app does not declare", () => {
    expect(
      fieldsToSave([CLIENT_ID], { clientId: "a", clientSecret: PLANTED }),
    ).toEqual({ clientId: "a" });
  });
});

describe("whether the form changed anything", () => {
  const saved = { clientId: "Iv1.abc" };

  it("no, when it holds what was saved and no secret was typed", () => {
    expect(isChanged(FIELDS, firstDraft(FIELDS, saved), saved)).toBe(false);
    expect(
      isChanged(FIELDS, { clientId: " Iv1.abc ", clientSecret: " " }, saved),
    ).toBe(false);
  });

  it("yes, when a setting differs", () => {
    expect(
      isChanged(FIELDS, { clientId: "Iv1.new", clientSecret: "" }, saved),
    ).toBe(true);
  });

  it("yes, when a secret was typed", () => {
    expect(
      isChanged(FIELDS, { clientId: "Iv1.abc", clientSecret: PLANTED }, saved),
    ).toBe(true);
  });

  it("yes, when another choice was picked", () => {
    expect(
      isChanged(
        [ENVIRONMENT],
        { environment: "sandbox" },
        { environment: "production" },
      ),
    ).toBe(true);
  });
});

describe("the form after a save", () => {
  it("empties every secret field and keeps the rest", () => {
    const after = withoutSecrets(FIELDS, {
      clientId: "Iv1.abc",
      clientSecret: PLANTED,
    });
    expect(after).toEqual({ clientId: "Iv1.abc", clientSecret: "" });
    expect(JSON.stringify(after)).not.toContain(PLANTED);
  });
});

describe("the accounts a change disconnects", () => {
  it("counts the organization's and the vaults' together", () => {
    expect(
      dependentCount({
        dependents: { orgConnections: 1, vaultConnections: 2 },
      }),
    ).toBe(3);
    expect(
      dependentCount({
        dependents: { orgConnections: 0, vaultConnections: 0 },
      }),
    ).toBe(0);
  });

  it("says one account and several", () => {
    expect(accountsWords(1)).toBe("1 connected account");
    expect(accountsWords(3)).toBe("3 connected accounts");
  });

  it("a save says how many are disconnected, or that none is", () => {
    expect(saveEffect(3, "GitHub")).toBe(
      "3 connected accounts will be disconnected. Each has to be connected again, with your own app.",
    );
    expect(saveEffect(0, "GitHub")).toBe(
      "No GitHub account is connected now, so nothing is disconnected.",
    );
  });

  it("a removal says how many, and what sign-ins use after it", () => {
    expect(removeEffect(1, "GitHub", true)).toBe(
      "1 connected account will be disconnected. New GitHub sign-ins go back to OneCLI's app.",
    );
    expect(removeEffect(0, "GitHub", true)).toBe(
      "New GitHub sign-ins go back to OneCLI's app.",
    );
    expect(removeEffect(2, "GitHub", false)).toBe(
      "2 connected accounts will be disconnected. GitHub cannot connect until you add an OAuth app again.",
    );
  });

  // The API deletes the connected accounts on a save and on a removal, so
  // no sentence may promise the opposite.
  it("never says that sign-ins made before keep working", () => {
    const said = [
      saveEffect(0, "GitHub"),
      saveEffect(2, "GitHub"),
      removeEffect(0, "GitHub", true),
      removeEffect(2, "GitHub", true),
      removeEffect(2, "GitHub", false),
    ].join(" ");
    expect(said).not.toMatch(/keep working/i);
  });
});

describe("the callback URL", () => {
  const ORIGIN = "https://api.example.test";

  // The paths are the API's own: an OAuth app with another URL in it
  // cannot send anyone back.
  it("is the API's own callback path for an app", () => {
    for (const provider of ["github", "slack", "jfrog-artifactory"]) {
      expect(appCallbackUrl(ORIGIN, provider)).toBe(
        `${ORIGIN}${appCallbackPath(provider)}`,
      );
    }
  });

  it("is the API's one callback path for every group", () => {
    expect(OAUTH_CLIENT_GROUP_IDS.length).toBeGreaterThan(0);
    for (const group of OAUTH_CLIENT_GROUP_IDS) {
      expect(groupCallbackUrl(ORIGIN, group)).toBe(
        `${ORIGIN}${vendorCallbackPath(group)}`,
      );
    }
  });

  it("is the group's for an app of a group, else the app's own", () => {
    expect(callbackUrl(ORIGIN, { provider: "github", group: null })).toBe(
      `${ORIGIN}/v1/apps/github/callback`,
    );
    expect(
      callbackUrl(ORIGIN, {
        provider: "gmail",
        group: { id: "google", name: "Google" },
      }),
    ).toBe(`${ORIGIN}/v1/apps/oauth/google/callback`);
  });
});

describe("a refused save", () => {
  it("says the settings were not accepted, for a bad body", () => {
    for (const status of [400, 422]) {
      expect(saveProblem(refusal(status))).toEqual({
        message:
          "These settings were not accepted. Check each field, then save again.",
        requestId: null,
      });
    }
  });

  it("says no permission, and that the app is gone", () => {
    expect(saveProblem(refusal(403)).message).toBe(
      "You do not have permission to change this app.",
    );
    expect(saveProblem(refusal(404)).message).toBe(
      "This app no longer takes an OAuth app of your own.",
    );
  });

  it("anything else: nothing changed, with the request id to quote", () => {
    expect(saveProblem(refusal(500))).toEqual({
      message: "Could not save. Nothing changed. Try again.",
      requestId: "req-7",
    });
    expect(saveProblem(new Error("offline"))).toEqual({
      message: "Could not save. Nothing changed. Try again.",
      requestId: null,
    });
  });

  it("never repeats the API's own words", () => {
    for (const status of [400, 403, 404, 422, 500])
      expect(saveProblem(refusal(status)).message).not.toContain("own words");
  });
});

describe("a refused removal", () => {
  it("says it is already removed, or no permission", () => {
    expect(removeProblem(refusal(404))).toEqual({
      message: "It is already removed. Close this and it will go.",
      requestId: null,
    });
    expect(removeProblem(refusal(403)).message).toBe(
      "You do not have permission to change this app.",
    );
  });

  it("anything else: nothing changed, with the request id to quote", () => {
    expect(removeProblem(refusal(503))).toEqual({
      message: "Could not remove it. Nothing changed. Try again.",
      requestId: "req-7",
    });
    expect(removeProblem(new Error("offline")).requestId).toBeNull();
  });
});

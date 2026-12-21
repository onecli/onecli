import { describe, expect, it } from "vitest";
import { activityServiceLabel } from "./activity-service-mark";

const GMAIL = { name: "Gmail", icon: "/gmail.svg", darkIcon: null };
const HOST = { name: "httpbin.org", icon: null, darkIcon: null };

describe("a request's service on hover", () => {
  it("names the app before the account, as a session's row does", () => {
    expect(
      activityServiceLabel(
        { services: [{ id: "s1", name: "ada@example.com" }] },
        GMAIL,
      ),
    ).toBe("Gmail: ada@example.com");
  });

  it("says a service named as its app once", () => {
    expect(
      activityServiceLabel({ services: [{ id: "s1", name: "gmail" }] }, GMAIL),
    ).toBe("gmail");
  });

  it("is a plain key's own name, and the host when no service was used", () => {
    expect(
      activityServiceLabel(
        { services: [{ id: "s1", name: "Test key" }] },
        HOST,
      ),
    ).toBe("Test key");
    expect(activityServiceLabel({ services: [] }, HOST)).toBe("httpbin.org");
  });
});

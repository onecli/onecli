import { describe, expect, it } from "vitest";
import { keyPermissionsOf } from "./key-permissions";

describe("where a key's permissions are set", () => {
  it("is the key's own user in AWS, on its permissions", () => {
    expect(keyPermissionsOf("aws", "dana")).toEqual({
      page: "https://console.aws.amazon.com/iam/home#/users/details/dana?section=permissions",
      linkText: null,
      change: null,
    });
    expect(keyPermissionsOf("aws", "sam@acme.com")?.page).toBe(
      "https://console.aws.amazon.com/iam/home#/users/details/sam%40acme.com?section=permissions",
    );
  });

  // A root key's permissions are not set on a user, and a name is text from
  // AWS: one that is not a user's never becomes part of the address.
  it.each([null, "", "root", ".", "..", "a/b", "a b", "x?y", "a".repeat(65)])(
    "is AWS's list of users when the user is %j",
    (user) => {
      expect(keyPermissionsOf("aws", user)?.page).toBe(
        "https://console.aws.amazon.com/iam/home#/users",
      );
    },
  );

  it("is one page for every key of the other apps", () => {
    const page = "https://cloud.onyx.app/admin/service-accounts";
    expect(keyPermissionsOf("onyx", null)?.page).toBe(page);
    expect(keyPermissionsOf("onyx", "dana")?.page).toBe(page);
  });

  // A PagerDuty key does what its user's role allows: there is no permission
  // to add, and the page is about roles.
  it("has words of its own for an app whose key is not given a permission", () => {
    expect(keyPermissionsOf("pagerduty", null)).toEqual({
      page: "https://docs.pagerduty.com/account-admin/advanced-permissions",
      linkText: "About roles",
      change: "Change the role of the key's user",
    });
  });

  // Its key is read again all the same.
  it("has no page for Navan, whose documentation gives no address", () => {
    expect(keyPermissionsOf("navan", null)).toEqual({
      page: null,
      linkText: null,
      change: null,
    });
  });

  it("is nowhere for a sign-in, for a key that is not asked, and for no app", () => {
    for (const id of ["gmail", "stripe", "aws-role", "constructor"])
      expect(keyPermissionsOf(id, "dana"), id).toBeNull();
  });
});

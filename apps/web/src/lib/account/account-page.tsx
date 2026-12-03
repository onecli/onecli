import type { Metadata } from "next";
import { AccountProfilePage } from "./account-profile-page";

export const metadata: Metadata = {
  title: "Account",
};

/**
 * Every `/account` address: the person's own account (name, password,
 * deleting the account), as a page in the 3.0 shell. The same page for
 * everyone, with an organization or without one.
 *
 * It reads nothing on the server, so the link prefetches all of it and the
 * page shows on the click. Every fact on it comes from `GET /v2/me` in the
 * browser, under the dashboard layout, which renders no page until the
 * person is signed in and sends a signed-out visitor to sign in (as for
 * every `/o/...` page).
 */
export default function AccountPage() {
  return <AccountProfilePage />;
}

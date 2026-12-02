import { PageHeader } from "@dashboard/page-header";
import { showsPasswordSignIn } from "@private/password-sign-in";
import { AccountProfileSections } from "@/lib/account/_components/account-profile-sections";

/** Self-hosted sign-in has a password to change. */
export const SHOWS_PASSWORD = showsPasswordSignIn();

/**
 * `/account`: the person's own account on the 3.0 screens. A plain header
 * (no banner, no mascot) and the cards, grouped like Settings > General:
 * who you are, how you sign in, and the danger zone. Every
 * fact on it comes from `GET /v2/me` in the browser
 * (`AccountProfileSections`); this server part reads nothing.
 */
export const AccountProfilePage = () => (
  <div className="flex flex-col gap-6">
    <PageHeader
      title="Account"
      description="How you appear to teammates and agents."
    />
    <AccountProfileSections showsPassword={SHOWS_PASSWORD} />
  </div>
);

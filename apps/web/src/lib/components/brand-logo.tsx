import { BrandWordmark } from "./brand-wordmark";

/** The logo block that opens each standalone screen (sign-in, invites, errors). */
export const BrandLogo = () => (
  <div className="mb-8">
    <BrandWordmark width={140} preload />
  </div>
);

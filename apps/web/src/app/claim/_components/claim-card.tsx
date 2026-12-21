import { PageCard } from "@/lib/components/page-card";
import { PageTitle } from "@/lib/components/page-title";

/** A step of the claim page: the page's title over one card. */
export const ClaimCard = ({ children }: { children: React.ReactNode }) => (
  <>
    <PageTitle>Approve your agent</PageTitle>
    <PageCard>{children}</PageCard>
  </>
);

import { DefaultHomeRedirect } from "@/lib/dashboard/default-home-redirect";

/** The org index: the viewer's default org's home, or org creation when
 *  they belong to no org. Picked in the browser from `/v2/me`. */
export default function OrgIndexPage() {
  return <DefaultHomeRedirect noOrg="/create-org" />;
}

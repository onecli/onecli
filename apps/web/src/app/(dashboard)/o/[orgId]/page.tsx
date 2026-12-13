import { OrgHomeForward } from "./_components/org-home-forward";

interface Props {
  params: Promise<{ orgId: string }>;
}

/**
 * `/o/<orgId>`: the organization has no page of its own. It opens the
 * vault the person last used here, or their first one.
 */
export default async function OrgHomePage({ params }: Props) {
  const { orgId } = await params;
  return <OrgHomeForward orgId={orgId} />;
}

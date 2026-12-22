import type { Metadata } from "next";
import { OrgGeneralPageBody } from "./_components/org-general-page-body";

export const metadata: Metadata = { title: "Organization settings" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function OrgGeneralPage({ params }: Props) {
  const { orgId } = await params;
  return <OrgGeneralPageBody orgId={orgId} />;
}

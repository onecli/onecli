import type { Metadata } from "next";
import { ApiKeysPageBody } from "./_components/api-keys-page-body";

export const metadata: Metadata = { title: "API keys" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function ApiKeysPage({ params }: Props) {
  const { orgId } = await params;
  return <ApiKeysPageBody orgId={orgId} />;
}

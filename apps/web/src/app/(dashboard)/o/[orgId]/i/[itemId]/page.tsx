import type { Metadata } from "next";
import { ItemScreen } from "./_components/item-screen";

export const metadata: Metadata = { title: "Item" };

interface Props {
  params: Promise<{ orgId: string; itemId: string }>;
}

export default async function ItemPage({ params }: Props) {
  const { orgId, itemId } = await params;
  return <ItemScreen orgId={orgId} itemId={itemId} />;
}

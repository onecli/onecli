import { redirect } from "next/navigation";
import { usageActivityPath } from "@/lib/navigation";

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Activity is Usage's second tab now. A vault's old Activity address
 * forwards there, kept to that vault, with the filters it carried.
 */
export default async function VaultActivityPage({
  params,
  searchParams,
}: Props) {
  const { orgId, vaultId } = await params;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string" && key !== "vault") query.set(key, value);
  }
  query.set("vault", vaultId);
  redirect(`${usageActivityPath(orgId)}?${query.toString()}`);
}

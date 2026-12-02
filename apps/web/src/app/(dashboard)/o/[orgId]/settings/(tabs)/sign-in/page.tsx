import type { Metadata } from "next";
import { SignInScreen } from "@private/settings";

export const metadata: Metadata = { title: "Sign-in" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function SignInPage({ params }: Props) {
  const { orgId } = await params;
  return <SignInScreen orgId={orgId} />;
}

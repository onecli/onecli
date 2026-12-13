import type { Metadata } from "next";
import { KeysScreen } from "@/lib/screens/keys/keys-screen";

export const metadata: Metadata = { title: "API keys" };

export default function ApiKeysPage() {
  return <KeysScreen />;
}

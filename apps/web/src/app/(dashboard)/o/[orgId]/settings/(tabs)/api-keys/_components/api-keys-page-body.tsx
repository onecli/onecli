"use client";

import { useAuth } from "@/providers/auth-provider";
import { KeysScreen } from "@/lib/screens/keys/keys-screen";

export interface ApiKeysPageBodyProps {
  orgId: string;
}

/**
 * Gives the keys screen the two things only the app knows: whether this
 * sign-in has a password the server can check, and how to sign out. The
 * sign-in itself says the first: it offers a password sign-in or it does
 * not.
 */
export const ApiKeysPageBody = ({ orgId }: ApiKeysPageBodyProps) => {
  const { signOut, signInWithPassword } = useAuth();
  return (
    <div className="flex flex-col gap-4">
      <KeysScreen
        orgId={orgId}
        canCheckPassword={signInWithPassword !== undefined}
        onSignInAgain={() => void signOut()}
      />
    </div>
  );
};

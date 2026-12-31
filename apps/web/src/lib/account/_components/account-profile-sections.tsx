"use client";

import { ProfileForm } from "@/app/(dashboard)/account/preferences/_components/profile-form";
import { useMe } from "@/hooks/use-me";
import { DevicesCard } from "@/lib/account/devices/devices-card";
import { DEVICES_LINE } from "@/lib/account/devices/device-words";
import { ScreenError } from "@/lib/screens/screen-error";
import { ACCOUNT_SECTION_WORDS } from "./account-card-words";
import { ChangePasswordCard } from "./change-password-card";
import { ChangePasswordCardSkeleton } from "./change-password-card-skeleton";
import { DeleteAccountCard } from "./delete-account-card";
import { DeleteAccountCardSkeleton } from "./delete-account-card-skeleton";
import { ProfileSection } from "./profile-section";

export interface AccountProfileSectionsProps {
  /** This build signs in with a password (self-hosted). */
  showsPassword: boolean;
}

/**
 * The account's cards, from `GET /v2/me`: your name, how you sign in, your
 * devices, and the danger zone.
 */
export const AccountProfileSections = ({
  showsPassword,
}: AccountProfileSectionsProps) => {
  const me = useMe();

  if (me.isError) {
    return (
      <ScreenError
        title="Could not load your profile"
        onRetry={() => void me.refetch()}
        retrying={me.isFetching}
      />
    );
  }

  const user = me.data?.user;

  return (
    <>
      <ProfileSection {...ACCOUNT_SECTION_WORDS.you}>
        <ProfileForm />
      </ProfileSection>
      {showsPassword && (
        <ProfileSection {...ACCOUNT_SECTION_WORDS.signIn}>
          {user ? (
            <ChangePasswordCard hasPassword={user.signsInWithEmail} />
          ) : (
            <ChangePasswordCardSkeleton />
          )}
        </ProfileSection>
      )}
      <ProfileSection title="Devices" line={DEVICES_LINE}>
        <DevicesCard />
      </ProfileSection>
      <ProfileSection {...ACCOUNT_SECTION_WORDS.dangerZone}>
        {user ? (
          <DeleteAccountCard email={user.email} />
        ) : (
          <DeleteAccountCardSkeleton />
        )}
      </ProfileSection>
    </>
  );
};

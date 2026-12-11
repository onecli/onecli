"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import { ProfileForm } from "@/app/(dashboard)/account/preferences/_components/profile-form";
import { useMe } from "@/hooks/use-me";
import { DevicesCard } from "@/lib/account/devices/devices-card";
import { DEVICES_LINE } from "@/lib/account/devices/device-words";
import { ScreenError } from "@/lib/screens/screen-error";
import { ChangePasswordCard } from "./change-password-card";
import { DeleteAccountCard } from "./delete-account-card";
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
      <ProfileSection
        title="You"
        line="Your name, and the email you sign in with."
      >
        <ProfileForm />
      </ProfileSection>
      {showsPassword && (
        <ProfileSection title="Sign-in" line="How you sign in to OneCLI.">
          {user ? (
            <ChangePasswordCard hasPassword={user.signsInWithEmail} />
          ) : (
            <Skeleton className="h-32 w-full" />
          )}
        </ProfileSection>
      )}
      <ProfileSection title="Devices" line={DEVICES_LINE}>
        <DevicesCard />
      </ProfileSection>
      <ProfileSection title="Danger zone" line="This cannot be undone.">
        {user ? (
          <DeleteAccountCard email={user.email} />
        ) : (
          <Skeleton className="h-24 w-full" />
        )}
      </ProfileSection>
    </>
  );
};

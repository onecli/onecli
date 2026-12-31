import { ProfileFormSkeleton } from "@/app/(dashboard)/account/preferences/_components/profile-form-skeleton";
import { DevicesCardSkeleton } from "@/lib/account/devices/devices-card-skeleton";
import { DEVICES_LINE } from "@/lib/account/devices/device-words";
import { ACCOUNT_SECTION_WORDS } from "./account-card-words";
import { ChangePasswordCardSkeleton } from "./change-password-card-skeleton";
import { DeleteAccountCardSkeleton } from "./delete-account-card-skeleton";
import { ProfileSection } from "./profile-section";

export interface AccountSectionsSkeletonProps {
  /** This build signs in with a password (self-hosted). */
  showsPassword: boolean;
}

/**
 * The account's sections while the page loads: their real headings and
 * each card's own skeleton, the ones the cards draw while they read, so
 * the page is one picture until it lands.
 */
export const AccountSectionsSkeleton = ({
  showsPassword,
}: AccountSectionsSkeletonProps) => (
  <>
    <ProfileSection {...ACCOUNT_SECTION_WORDS.you}>
      <ProfileFormSkeleton />
    </ProfileSection>
    {showsPassword ? (
      <ProfileSection {...ACCOUNT_SECTION_WORDS.signIn}>
        <ChangePasswordCardSkeleton />
      </ProfileSection>
    ) : null}
    <ProfileSection title="Devices" line={DEVICES_LINE}>
      <DevicesCardSkeleton />
    </ProfileSection>
    <ProfileSection {...ACCOUNT_SECTION_WORDS.dangerZone}>
      <DeleteAccountCardSkeleton />
    </ProfileSection>
  </>
);

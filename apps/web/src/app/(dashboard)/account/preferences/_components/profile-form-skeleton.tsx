import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@onecli/ui/components/card";
import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { PROFILE_FORM_WORDS } from "./profile-form-words";

/**
 * `ProfileForm` while `GET /v2/me` loads: the same card, with its words
 * (they need no read), grey fields, the email's hint line, and Save
 * changes at its own size. The page's skeleton draws it too.
 */
export const ProfileFormSkeleton = () => (
  <Card aria-hidden="true">
    <CardHeader>
      <CardTitle>{PROFILE_FORM_WORDS.title}</CardTitle>
      <CardDescription>{PROFILE_FORM_WORDS.description}</CardDescription>
    </CardHeader>
    <CardContent className="flex flex-col gap-4">
      <div className="grid gap-2">
        <Label>Name</Label>
        <Skeleton className="h-8 w-full" />
      </div>
      <div className="grid gap-2">
        <Label>Email</Label>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-4 w-56 max-w-full" />
      </div>
      <ButtonSkeleton label={PROFILE_FORM_WORDS.save} className="w-fit" />
    </CardContent>
  </Card>
);

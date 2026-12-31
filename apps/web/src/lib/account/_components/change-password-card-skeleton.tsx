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
import { PASSWORD_CARD_WORDS } from "./account-card-words";

/**
 * `ChangePasswordCard` while `GET /v2/me` loads: the password form, its
 * words and grey fields, as most people with a password see it.
 */
export const ChangePasswordCardSkeleton = () => (
  <Card aria-hidden="true">
    <CardHeader>
      <CardTitle>{PASSWORD_CARD_WORDS.title}</CardTitle>
      <CardDescription>{PASSWORD_CARD_WORDS.description}</CardDescription>
    </CardHeader>
    <CardContent>
      <div className="grid max-w-sm gap-4">
        <div className="grid gap-2">
          <Label>{PASSWORD_CARD_WORDS.current}</Label>
          <Skeleton className="h-8 w-full" />
        </div>
        <div className="grid gap-2">
          <Label>{PASSWORD_CARD_WORDS.next}</Label>
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-4 w-36" />
        </div>
        <div>
          <ButtonSkeleton label={PASSWORD_CARD_WORDS.submit} />
        </div>
      </div>
    </CardContent>
  </Card>
);

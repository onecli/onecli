import { Card } from "@onecli/ui/components/card";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { DELETE_ACCOUNT_WORDS } from "./account-card-words";

/** `DeleteAccountCard` while `GET /v2/me` loads: its words, which need no
 *  read, and its button at its own size. */
export const DeleteAccountCardSkeleton = () => (
  <Card aria-hidden="true" className="border-destructive/40 p-6">
    <div className="flex flex-col gap-4">
      <div>
        <h3 className="text-base font-semibold">
          {DELETE_ACCOUNT_WORDS.title}
        </h3>
        <p className="text-muted-foreground text-sm">
          {DELETE_ACCOUNT_WORDS.body}
        </p>
      </div>
      <div className="flex justify-end">
        <ButtonSkeleton label={DELETE_ACCOUNT_WORDS.action} />
      </div>
    </div>
  </Card>
);

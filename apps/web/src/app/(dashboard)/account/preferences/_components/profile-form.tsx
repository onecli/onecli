"use client";

import { useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@onecli/ui/components/card";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { toast } from "sonner";
import { useMe, useUpdateMe } from "@/hooks/use-me";
import { ProfileFormSkeleton } from "./profile-form-skeleton";
import { PROFILE_FORM_WORDS } from "./profile-form-words";

/**
 * Your name and email, from `GET /v2/me`. Saving sends `PATCH /v2/me`. The
 * field keeps what you typed (`draft`) until you save, and shows the stored
 * name otherwise.
 */
export const ProfileForm = () => {
  const me = useMe();
  const update = useUpdateMe();
  const [draft, setDraft] = useState<string | null>(null);

  const storedName = me.data?.user.name ?? "";
  const name = draft ?? storedName;

  const handleSave = () => {
    update.mutate(name, {
      onSuccess: () => {
        setDraft(null);
        toast.success("Profile updated");
      },
      onError: () => toast.error("Failed to update profile"),
    });
  };

  if (me.isPending) return <ProfileFormSkeleton />;

  const signsInWithEmail = me.data?.user.signsInWithEmail ?? false;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{PROFILE_FORM_WORDS.title}</CardTitle>
        <CardDescription>{PROFILE_FORM_WORDS.description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-2">
          <Label htmlFor="name">Name</Label>
          <Input
            id="name"
            value={name}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Your name"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" value={me.data?.user.email ?? ""} disabled />
          <p className="text-muted-foreground text-xs">
            {signsInWithEmail
              ? "This is the email you sign in with."
              : "Your sign-in provider manages this email."}
          </p>
        </div>
        <Button
          onClick={handleSave}
          loading={update.isPending}
          disabled={name === storedName || update.isPending}
          className="w-fit"
        >
          {update.isPending ? "Saving..." : PROFILE_FORM_WORDS.save}
        </Button>
      </CardContent>
    </Card>
  );
};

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
import { Skeleton } from "@onecli/ui/components/skeleton";
import { toast } from "sonner";
import { useMe, useUpdateMe } from "@/hooks/use-me";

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

  if (me.isPending) {
    return (
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-4 w-40" />
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-2">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-8 w-full" />
          </div>
          <div className="grid gap-2">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-8 w-full" />
          </div>
          <Skeleton className="h-8 w-24" />
        </CardContent>
      </Card>
    );
  }

  const signsInWithEmail = me.data?.user.signsInWithEmail ?? false;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Your details</CardTitle>
        <CardDescription>Update your display name.</CardDescription>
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
          {update.isPending ? "Saving..." : "Save changes"}
        </Button>
      </CardContent>
    </Card>
  );
};

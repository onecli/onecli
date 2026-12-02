"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@onecli/ui/components/button";
import { Card } from "@onecli/ui/components/card";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useAuth } from "@/providers/auth-provider";
import { useCreateOrg } from "@/hooks/use-org-general";

export const CreateOrgForm = () => {
  const { user } = useAuth();
  const router = useRouter();
  const defaultName = user?.name
    ? `${user.name}'s Org`
    : user?.email
      ? `${user.email.split("@")[0]}'s Org`
      : "";
  const [name, setName] = useState(defaultName);
  const create = useCreateOrg();
  const pending = create.isPending;

  const handleCreate = () => {
    create.mutate(name, {
      onSuccess: ({ redirectTo }) => router.push(redirectTo),
      onError: (error) => toast.error(error.message),
    });
  };

  return (
    <Card className="w-full max-w-lg p-8">
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-semibold">Create a new organization</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Organizations are a way to group your workspaces. Each organization
            can be configured with different team members.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="org-name">Name</Label>
          <Input
            id="org-name"
            placeholder="My Organization"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          <p className="text-muted-foreground text-xs">
            What is the name of your company or team? You can change this later.
          </p>
        </div>

        <div className="flex justify-end">
          <Button
            onClick={handleCreate}
            loading={pending}
            disabled={!name.trim()}
          >
            {pending ? "Creating…" : "Create organization"}
          </Button>
        </div>
      </div>
    </Card>
  );
};

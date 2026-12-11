"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { ConfirmIdentityForm } from "./confirm-identity-form";
import { SignInAgain } from "./sign-in-again";
import { ReauthenticationRequiredError } from "./api";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { BrandLogo } from "@/lib/components/brand-logo";
import { useMe } from "@/hooks/use-me";
import { useAuth } from "@/providers/auth-provider";
import { parkReturn } from "@/lib/auth/post-auth-return";
import { onboardingPath, orgHomePath } from "@/lib/navigation";
import { useCliConnectOptions, useConfirmCliSession } from "./hooks";

/** The part of the code the terminal prints for the person to match. */
const SHORT_CODE_LENGTH = 8;

interface CliAuthConfirmProps {
  code?: string;
}

export const CliAuthConfirm = ({ code }: CliAuthConfirmProps) => {
  const { data, isPending, isError } = useCliConnectOptions(code);
  // Who the device signs in as. A failed read only hides the line.
  const email = useMe().data?.user.email ?? null;
  const confirm = useConfirmCliSession();
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
  // Only a sign-in with a password here can type it again. Any other
  // (the hosted sign-in) confirms by signing in again.
  const canCheckPassword = useAuth().signInWithPassword !== undefined;
  // The server could check a password, and this person has none.
  const [noPassword, setNoPassword] = useState(false);
  const router = useRouter();

  if (!code) {
    return (
      <Message
        title="Invalid link"
        description="This authentication link is missing a session code. Re-run the command in your terminal."
      />
    );
  }

  if (confirm.isSuccess) {
    // On its way to the first-run steps (`submit`): nothing left to do here.
    // It shows at once, not faded in: the next page replaces it within a
    // moment, and a fade would only flash a blank page.
    const movingOn = confirm.data.firstRunVaultId !== null;
    return (
      <Layout>
        <div
          className={cn(
            "flex flex-col items-center gap-5 text-center",
            !movingOn && "animate-in fade-in zoom-in-95 duration-500",
          )}
        >
          <div className="bg-brand/10 flex size-16 items-center justify-center rounded-none">
            <Check className="text-brand size-8" strokeWidth={2.5} />
          </div>
          <div>
            <h1 className="text-3xl font-semibold tracking-tight">
              Device signed in
            </h1>
            <p className="text-muted-foreground mt-2">
              {movingOn
                ? "Taking you to the next step…"
                : "You can close this tab and return to your terminal."}
            </p>
          </div>
          {movingOn ? null : (
            <Button asChild variant="outline">
              <Link href={orgHomePath(confirm.variables.organizationId)}>
                Open dashboard
              </Link>
            </Button>
          )}
        </div>
      </Layout>
    );
  }

  if (isPending) {
    return (
      <Layout>
        <div className="flex flex-col items-center gap-4 py-10">
          <div className="text-brand size-8 animate-spin rounded-full border-2 border-current border-t-transparent" />
          <p className="text-muted-foreground text-sm">
            Loading your organizations…
          </p>
        </div>
      </Layout>
    );
  }

  const orgs = data?.organizations ?? [];
  const firstOrg = orgs[0];

  if (isError || !firstOrg) {
    return (
      <Message
        title={isError ? "Sign in to continue" : "No organization yet"}
        description={
          isError
            ? "You will come back here to confirm."
            : "Finish setting up OneCLI in the dashboard, then reopen this link."
        }
        action={
          <Button asChild size="lg" variant={isError ? "brand" : "outline"}>
            <a
              href="/auth/login"
              // Signing in comes back to this link, not to the dashboard.
              onClick={() =>
                parkReturn("/auth/cli", new URLSearchParams({ code }))
              }
            >
              {isError ? "Sign in" : "Go to OneCLI"}
            </a>
          </Button>
        }
      />
    );
  }

  const activeOrgId =
    orgs.find((o) => o.id === selectedOrgId)?.id ?? firstOrg.id;
  const needsIdentity = confirm.error instanceof ReauthenticationRequiredError;
  // The server decides when a sign-in is too old: its refusal is the cue.
  const signInAgain = noPassword || (needsIdentity && !canCheckPassword);
  const submit = () =>
    confirm.mutate(
      { code, organizationId: activeOrgId },
      {
        // A brand-new account goes on to its first-run steps: the server
        // names their vault only when this sign-in made their organization.
        onSuccess: ({ firstRunVaultId }, { organizationId }) => {
          if (firstRunVaultId !== null)
            router.replace(
              onboardingPath(organizationId, firstRunVaultId, "terminal"),
            );
        },
      },
    );
  const shortCode =
    code.length >= SHORT_CODE_LENGTH
      ? // Two groups of four, the way the terminal prints it.
        `${code.slice(0, 4)}-${code.slice(4, SHORT_CODE_LENGTH)}`
      : null;

  const deviceName = data?.deviceName ?? null;

  return (
    <Layout>
      <h1 className="mb-8 text-center text-4xl font-semibold tracking-tight">
        Sign in this device
      </h1>

      <div className="animate-in fade-in slide-in-from-bottom-2 w-full max-w-sm rounded-2xl border border-border/50 bg-card p-8 duration-500">
        <div className="space-y-5">
          {email || deviceName || shortCode ? (
            <dl className="divide-y rounded-lg border text-sm">
              {email ? (
                <div className="flex flex-col gap-0.5 px-3 py-2">
                  <dt className="text-muted-foreground text-xs">
                    Signed in as
                  </dt>
                  <dd className="font-medium break-words" translate="no">
                    {email}
                  </dd>
                </div>
              ) : null}
              {deviceName ? (
                <div className="flex flex-col gap-0.5 px-3 py-2">
                  <dt className="text-muted-foreground text-xs">Terminal</dt>
                  <dd className="font-medium break-words" translate="no">
                    {deviceName}
                  </dd>
                </div>
              ) : null}
              {shortCode ? (
                // The one thing here that ties this page to the person's own
                // terminal: a link sent by someone else shows another code.
                <div className="flex flex-col gap-2 px-3 py-4 text-center">
                  <dt className="text-foreground text-sm text-balance">
                    Check that this code matches the one in your terminal
                  </dt>
                  <dd
                    className="font-mono text-3xl font-semibold tracking-widest"
                    translate="no"
                  >
                    {shortCode}
                  </dd>
                  <dd className="text-muted-foreground text-xs text-balance">
                    No match, or you did not start this? Close this page.
                  </dd>
                </div>
              ) : null}
            </dl>
          ) : null}

          {orgs.length > 1 && (
            <Field label="Organization">
              <Select
                value={activeOrgId}
                onValueChange={(v) => {
                  setSelectedOrgId(v);
                  confirm.reset();
                }}
              >
                <SelectTrigger className="w-full" aria-label="Organization">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {orgs.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}

          {signInAgain ? (
            <SignInAgain code={code} />
          ) : needsIdentity ? (
            <ConfirmIdentityForm
              organizationId={activeOrgId}
              onConfirmed={submit}
              onNoPassword={() => setNoPassword(true)}
            />
          ) : (
            <>
              {confirm.isError && (
                <p className="text-destructive text-sm">
                  {confirm.error instanceof Error
                    ? confirm.error.message
                    : "Something went wrong. Please try again."}
                </p>
              )}

              <Button
                variant="brand"
                size="lg"
                className="w-full text-base"
                loading={confirm.isPending}
                disabled={confirm.isPending}
                onClick={submit}
              >
                {confirm.isPending ? "Signing in…" : "Sign in this device"}
              </Button>
            </>
          )}
        </div>
      </div>

      <p className="text-muted-foreground mt-6 max-w-xs text-center text-xs">
        {data?.useOnly
          ? "This device will only start agent sessions, on the vaults you can use. You can sign it out on your Account page."
          : "This device acts as you, in the vaults you can use, and starts agent sessions. Its key lasts 90 days. You can sign it out on your Account page."}
      </p>
    </Layout>
  );
};

const Field = ({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) => (
  <div className="flex flex-col gap-1.5 text-left">
    <span className="text-muted-foreground text-xs font-medium">{label}</span>
    {children}
  </div>
);

const Message = ({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) => (
  <Layout>
    <div className="flex max-w-sm flex-col items-center gap-3 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="text-muted-foreground">{description}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  </Layout>
);

const Layout = ({ children }: { children: React.ReactNode }) => (
  <div className="bg-background flex min-h-svh flex-col items-center justify-center px-6 pb-24">
    <BrandLogo />
    {children}
  </div>
);

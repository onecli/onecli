"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@onecli/ui/components/card";
import { useSaveOrgApp } from "@/hooks/use-org-apps";
import type { OrgApp, OrgAppSummary } from "@/lib/api/v2-org-apps";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { CallbackUrl } from "./callback-url";
import { OrgAppFieldInput } from "./org-app-field-input";
import {
  accountsWords,
  callbackUrl,
  dependentCount,
  fieldsToSave,
  firstDraft,
  isChanged,
  missingFields,
  saveProblem,
  withoutSecrets,
  type OrgAppDraft,
} from "./org-app-words";
import { RemoveOrgAppDialog } from "./remove-org-app-dialog";
import { SaveOrgAppDialog } from "./save-org-app-dialog";

export interface OrgAppCardProps {
  /** What the app is and the settings it takes. */
  app: OrgAppSummary;
  /** What the organization saved for it. Never a secret. */
  saved: OrgApp;
  /** Where the API answers, for the callback URL. */
  apiOrigin: string;
}

/**
 * "Your own OAuth app": the settings of one app, Save and Remove. The
 * secret field is written and never read: it starts empty, is emptied
 * again after a save, and left empty it keeps the stored secret. A save
 * or a removal that disconnects accounts says how many and asks first.
 */
export const OrgAppCard = ({ app, saved, apiOrigin }: OrgAppCardProps) => {
  const id = useId();
  const save = useSaveOrgApp(app.provider);
  const [draft, setDraft] = useState<OrgAppDraft>(() =>
    firstDraft(app.fields, saved.settings),
  );
  const [askSave, setAskSave] = useState(false);
  const [askRemove, setAskRemove] = useState(false);

  // An app of a group shares one OAuth app with the group's other apps.
  const owner = app.group?.name ?? app.name;
  const count = dependentCount(saved);
  const missing = missingFields(app.fields, draft, saved.hasClientSecret);
  const inUse = saved.configured && saved.enabled;
  const ready =
    missing.length === 0 &&
    (!inUse || isChanged(app.fields, draft, saved.settings));
  const problem = save.isError ? saveProblem(save.error) : null;

  // `isPending` is set at once by `mutate`, and Save is disabled on it: a
  // second click cannot send a second call.
  const send = () => {
    if (save.isPending) return;
    save
      .mutateAsync(fieldsToSave(app.fields, draft))
      .then(() => {
        setDraft((typed) => withoutSecrets(app.fields, typed));
        // Lets go of the finished call, and of what was typed with it.
        save.reset();
      })
      // The refusal is drawn from `save.error` below. The values stay.
      .catch(() => undefined);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Your own OAuth app</h2>
        </CardTitle>
        <CardDescription>
          {app.group
            ? `One OAuth app serves every ${owner} app. Saving it here saves it for all of them.`
            : `New ${owner} sign-ins use it once it is saved.`}
          {app.hint ? ` ${app.hint}` : ""}
        </CardDescription>
      </CardHeader>
      <form
        noValidate
        className="flex flex-col gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          if (save.isPending || !ready) return;
          if (count > 0) setAskSave(true);
          else send();
        }}
      >
        <CardContent className="flex flex-col gap-5">
          {app.fields.map((field) => (
            <OrgAppFieldInput
              key={field.name}
              id={`${id}-${field.name}`}
              field={field}
              text={draft[field.name] ?? ""}
              onChange={(text) =>
                setDraft((typed) => ({ ...typed, [field.name]: text }))
              }
              hasClientSecret={saved.hasClientSecret}
              disabled={save.isPending}
            />
          ))}
          <CallbackUrl
            id={`${id}-callback`}
            url={callbackUrl(apiOrigin, app)}
            owner={owner}
          />
          <p className="text-muted-foreground text-sm">
            {count > 0
              ? `Saving or removing disconnects ${accountsWords(count)} made with the OAuth app in use now. Each has to be connected again.`
              : "No connected account is affected by a change now."}
          </p>
          {problem ? (
            <p role="alert" className="text-destructive text-sm">
              {problem.message}
              <RequestIdLine requestId={problem.requestId} />
            </p>
          ) : null}
        </CardContent>
        <CardFooter className="justify-between gap-3">
          {saved.configured ? (
            <Button
              type="button"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={save.isPending}
              onClick={() => setAskRemove(true)}
            >
              Remove
            </Button>
          ) : (
            <span />
          )}
          <Button type="submit" loading={save.isPending} disabled={!ready}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </CardFooter>
      </form>
      <SaveOrgAppDialog
        name={owner}
        count={count}
        open={askSave}
        onOpenChange={setAskSave}
        onConfirm={send}
      />
      <RemoveOrgAppDialog
        provider={app.provider}
        name={owner}
        count={count}
        serverApp={app.serverApp}
        open={askRemove}
        onOpenChange={setAskRemove}
        onRemoved={() => setDraft(firstDraft(app.fields, {}))}
      />
    </Card>
  );
};

"use client";

import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  isConnectFieldShown,
  type AppDefinition,
  type ConnectFileImport,
  type ConnectFormField,
} from "@onecli/api/apps/types";
import type { ConnectResponse } from "@onecli/api/apps/connect-credentials";
import { Button } from "@onecli/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@onecli/ui/components/collapsible";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { SetupGuideLink } from "@/lib/components/setup-guide-link";
import { useSaveCredentials } from "@/hooks/use-save-credentials";
import { useSavedFields } from "@/hooks/use-saved-fields";
import { ConnectLayout } from "./connect-layout";
import { OrDivider } from "./or-divider";
import { FieldInput } from "./field-input";
import { ConnectionStringPaste } from "./connection-string-paste";
import { ConnectionTestError } from "@/lib/api/connection-test-error";
import { ConnectionTestResult } from "@/lib/connections/connection-test-result";
import { focusOnMount } from "@/lib/focus-on-mount";

/** Defaults are submitted even when Advanced is never opened: a
 *  dropdown's chosen option, and the text a text field starts with. */
const initialValues = (fields: ConnectFormField[]): Record<string, string> =>
  Object.fromEntries(
    fields.flatMap((f) =>
      f.defaultValue !== undefined ? [[f.name, f.defaultValue]] : [],
    ),
  );

/** Prefilled values for this form's own non-secret fields only. */
const knownValues = (
  fields: ConnectFormField[],
  prefill: Record<string, string> | undefined,
): Record<string, string> =>
  Object.fromEntries(
    fields.flatMap((f) =>
      !f.secret && prefill?.[f.name] ? [[f.name, prefill[f.name]!]] : [],
    ),
  );

/** Whether `values` set any of `fields` away from its default, so the
 *  Advanced section opens to show it instead of saving it out of sight. */
const leavesDefault = (
  fields: ConnectFormField[],
  values: Record<string, string> | undefined,
): boolean =>
  fields.some(
    (f) =>
      !!values?.[f.name] &&
      values[f.name] !== (f.defaultValue ?? f.placeholder),
  );

/** The label field's placeholder: the app's hint without its `e.g.`, and
 *  without quotes around a single example (`"Orders (prod)"`). */
const labelPlaceholder = (hint: string | undefined): string => {
  const example = hint?.replace(/^e\.g\.\s*/, "");
  if (!example) return "personal, work…";
  return /^"[^"]*"$/.test(example) ? example.slice(1, -1) : example;
};

/** The account the form saved: its id, and `connection` only when the save
 *  made it (not a reconnect, nor a key the vault had already). */
export type SavedAccount = Pick<ConnectResponse, "connectionId" | "connection">;

export interface CredentialsFlowProps {
  app: {
    id: string;
    name: string;
    icon: string;
    darkIcon?: string;
    connectionType: string;
    labelHint?: string;
    /** Set for database apps (PostgreSQL): the form leads with a name. */
    database?: AppDefinition["database"];
    setupGuideUrl?: string;
  };
  fields: ConnectFormField[];
  fileImport?: ConnectFileImport;
  connectionId?: string;
  /** One more account of an app the vault has: kept beside the first. */
  another?: boolean;
  preContent?: ReactNode;
  onSuccess: (saved: SavedAccount) => void;
  vaultId?: string;
  orgId?: string;
  method?: string;
  onBack?: () => void;
  /** Opt-in verification keeps this form mounted until it resolves. */
  onSaved?: (response: ConnectResponse) => Promise<void>;
  progressLabel?: string;
  /** Database verification requires an explicit scope before any save. */
  beforeSave?: () => void;
}

export const CredentialsFlow = ({
  app,
  fields,
  fileImport,
  connectionId,
  another = false,
  preContent,
  onSuccess,
  vaultId,
  orgId,
  method,
  onBack,
  onSaved,
  progressLabel,
  beforeSave,
}: CredentialsFlowProps) => {
  const [values, setValues] = useState<Record<string, string>>(() =>
    initialValues(fields),
  );
  const [connectionLabel, setConnectionLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileError, setFileError] = useState(false);
  // A refused connection check, rendered with its code's own help.
  const [testError, setTestError] = useState<ConnectionTestError | null>(null);
  const submittingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const save = useSaveCredentials();
  const hasGroups = fields.some((f) => f.group);
  const groups = [
    ...new Set(fields.flatMap((f) => (f.group ? [f.group] : []))),
  ];
  const [activeGroup, setActiveGroup] = useState<string | null>(
    groups[0] ?? null,
  );
  const allVisibleFields = (
    hasGroups
      ? fields.filter((f) => !f.group || f.group === activeGroup)
      : fields
  ).filter((f) => isConnectFieldShown(f, values));
  const visibleFields = allVisibleFields.filter((f) => !f.optional);
  const advancedFields = allVisibleFields.filter((f) => f.optional);
  const hasInput = visibleFields.every((f) => !!values[f.name]?.trim());
  const busy = submitting || !!progressLabel;
  // A database is named like a saved favorite in a SQL client: the first
  // field, not tucked under Advanced.
  const nameFirst = !!app.database;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // A reconnect starts from what the connection already holds, for the
  // fields that say so (an AWS access key id, its region): the person types
  // only what changes, and the secret, which is never read back.
  const saved = useSavedFields({ connectionId, vaultId, orgId, fields });
  // The fields the person set themselves: typed in, pasted, imported or
  // reset. What the read brings never replaces one, however late it lands,
  // and whatever the field holds by then (emptied, or back at its default).
  const [edited, setEdited] = useState<ReadonlySet<string>>(() => new Set());
  const markEdited = (names: Iterable<string>) =>
    setEdited((prev) => new Set([...prev, ...names]));
  const setField = (name: string, value: string) => {
    markEdited([name]);
    setValues((prev) => ({ ...prev, [name]: value }));
  };
  // Taken into the form once, when the read lands, in the render that sees
  // it. A field the person set is left as it is.
  const [savedTaken, setSavedTaken] = useState(false);
  if (saved.data && !savedTaken) {
    setSavedTaken(true);
    const held = saved.data;
    setValues((prev) => ({
      ...prev,
      ...Object.fromEntries(
        fields.flatMap((f) => {
          const value = held[f.name];
          return value && !edited.has(f.name) ? [[f.name, value]] : [];
        }),
      ),
    }));
    // A saved value away from its default is under Advanced: show it.
    if (
      leavesDefault(
        fields.filter((f) => f.optional),
        held,
      )
    )
      setAdvancedOpen(true);
  }
  // The read failed: the form shows defaults, not what the connection
  // holds. Advanced opens, with a line saying so, so a default (the region)
  // is not saved over the real one out of sight.
  const savedFailed = saved.isError && advancedFields.some((f) => f.prefill);
  const [failureShown, setFailureShown] = useState(false);
  if (savedFailed && !failureShown) {
    setFailureShown(true);
    setAdvancedOpen(true);
  }
  // Until the read lands the form holds defaults, not what the connection
  // holds: saving waits for it, so no default replaces a saved value.
  const reading = saved.isLoading;
  // The keyboard goes to the first thing still to type (the secret), once
  // the first field came filled. Only while nobody has typed and it is still
  // where the form put it: a late read never moves a person's cursor.
  const untouched = edited.size === 0;
  useEffect(() => {
    if (!savedTaken || !saved.data || !untouched) return;
    const first = fields.find((f) => !f.optional);
    const next = fields.find((f) => !f.optional && !saved.data[f.name]);
    if (!next || !first || !saved.data[first.name]) return;
    if (document.activeElement?.id === `connect-${first.name}`)
      document.getElementById(`connect-${next.name}`)?.focus();
  }, [savedTaken, saved.data, untouched, fields]);
  const labelField = (
    <div className="grid gap-1.5">
      <Label htmlFor="connect-label">
        {nameFirst ? "Name" : "Connection label"}
      </Label>
      <Input
        id="connect-label"
        name="label"
        autoComplete="off"
        type="text"
        value={connectionLabel}
        onChange={(e) => setConnectionLabel(e.target.value)}
        placeholder={labelPlaceholder(app.labelHint)}
        className="min-h-11 text-sm"
        aria-describedby="connect-label-help"
        autoFocus={nameFirst}
      />
      <p
        id="connect-label-help"
        className="text-xs text-muted-foreground dark:text-foreground/70"
      >
        {nameFirst
          ? "Optional. Defaults to the database name."
          : "Optional - helps identify this account when you have multiple connections."}
      </p>
    </div>
  );

  const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !fileImport) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (submittingRef.current) return;
      try {
        const json: unknown = JSON.parse(String(reader.result));
        if (typeof json !== "object" || json === null)
          throw new Error("Invalid JSON file");
        const mapped: Record<string, string> = {};
        for (const [jsonKey, fieldName] of Object.entries(fileImport.keyMap)) {
          if (jsonKey in json) {
            const val: unknown = Reflect.get(json, jsonKey);
            if (typeof val === "string" && val) mapped[fieldName] = val;
          }
        }
        if (
          hasGroups &&
          "type" in json &&
          typeof json.type === "string" &&
          groups.includes(json.type)
        )
          setActiveGroup(json.type);
        // The file replaces what was typed. What it does not name (a region)
        // stays as the connection holds it, now or when the read lands.
        setFileError(false);
        setEdited(new Set(Object.keys(mapped)));
        setValues({ ...initialValues(fields), ...saved.data, ...mapped });
      } catch {
        setFileError(true);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const handleSubmit = async () => {
    if (!hasInput || reading || submittingRef.current || progressLabel) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      beforeSave?.();
      let response: ConnectResponse;
      try {
        response = await save.mutateAsync({
          appId: app.id,
          scope: orgId
            ? { kind: "organization", organizationId: orgId }
            : { kind: "vault", vaultId },
          body: {
            // Only what is on screen: a field hidden by `showWhen` (a CA
            // certificate under Encrypt only) is never submitted.
            fields: Object.fromEntries(
              Object.entries(values).filter(([name]) => {
                const f = fields.find((x) => x.name === name);
                return !f || isConnectFieldShown(f, values);
              }),
            ),
            connectionId,
            ...(another && !connectionId ? { another: true } : {}),
            ...(connectionLabel.trim()
              ? { label: connectionLabel.trim() }
              : {}),
            ...(method ? { method } : {}),
          },
        });
      } finally {
        // Credentials belong only to the mounted form, never the mutation cache.
        save.reset();
      }
      if (onSaved) await onSaved(response);
      else onSuccess(response);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to connect";
      setTestError(err instanceof ConnectionTestError ? err : null);
      setError(message);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };
  // On a reconnect a sample key in the empty secret field reads as the saved
  // one, which is never shown: the field says so instead.
  const asked = (field: ConnectFormField): ConnectFormField =>
    connectionId && field.secret
      ? { ...field, placeholder: "Enter it again" }
      : field;
  const alternateGroup =
    hasGroups && groups.length > 1
      ? groups.find((g) => g !== activeGroup)
      : null;
  const groupLabel = (group: string) =>
    group === "service_account"
      ? "service account key"
      : group === "authorized_user"
        ? "user credentials"
        : group;

  return (
    <ConnectLayout
      appName={app.name}
      appIcon={app.icon}
      appDarkIcon={app.darkIcon}
    >
      <form
        aria-label={`${app.name} credentials`}
        aria-busy={busy}
        className="space-y-5 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        {preContent}
        <SetupGuideLink appName={app.name} url={app.setupGuideUrl} />
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          {fileImport && (
            <>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={fileImport.accept}
                  onChange={handleFileImport}
                  className="hidden"
                />
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {fileImport.label}
                </Button>
                {fileError ? (
                  <p role="alert" className="mt-1.5 text-xs text-destructive">
                    That file is not valid JSON. Choose another, or fill in the
                    fields.
                  </p>
                ) : null}
              </div>
              <OrDivider label="or fill manually" />
            </>
          )}
          {nameFirst && (
            <ConnectionStringPaste
              onParsed={(parsed) => {
                markEdited([
                  ...Object.keys(knownValues(fields, parsed)),
                  "password",
                ]);
                setValues((prev) => ({
                  ...prev,
                  ...knownValues(fields, parsed),
                  // The password is secret, so `knownValues` skips it.
                  ...(parsed.password ? { password: parsed.password } : {}),
                }));
                // A pasted non-default port or TLS mode lives under Advanced:
                // show it, so nothing is filled out of sight.
                if (leavesDefault(advancedFields, parsed))
                  setAdvancedOpen(true);
              }}
            />
          )}
          {nameFirst && labelField}
          {visibleFields.map((field, i) => (
            <FieldInput
              key={field.name}
              field={asked(field)}
              value={values[field.name] ?? ""}
              onChange={(val) => setField(field.name, val)}
              connectionType={app.connectionType}
              autoFocus={!nameFirst && i === 0}
            />
          ))}
          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger
              type="button"
              className="group flex min-h-11 w-full items-center gap-2.5 text-xs text-muted-foreground dark:text-foreground/70 transition-colors hover:text-foreground"
            >
              <div className="bg-border h-px flex-1" />
              <span className="flex items-center gap-1">
                <ChevronRight
                  aria-hidden="true"
                  className="size-3 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
                />
                Advanced
              </span>
              <div className="bg-border h-px flex-1" />
            </CollapsibleTrigger>
            <CollapsibleContent className="overflow-hidden motion-safe:data-[state=closed]:animate-collapsible-up motion-safe:data-[state=open]:animate-collapsible-down motion-reduce:animate-none">
              <div className="mt-4 space-y-5">
                {savedFailed ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    The saved settings could not be loaded. Check these before
                    you save.
                  </p>
                ) : null}
                {advancedFields.map((field) => (
                  <FieldInput
                    key={field.name}
                    field={asked(field)}
                    value={values[field.name] ?? ""}
                    onChange={(val) => {
                      setField(field.name, val);
                      // The SSL-off message tells the user to change TLS;
                      // once they do, it no longer describes the form.
                      if (
                        field.name === "sslmode" &&
                        testError?.code === "SERVER_NO_TLS"
                      ) {
                        setError(null);
                        setTestError(null);
                      }
                    }}
                    connectionType={app.connectionType}
                  />
                ))}
                {/* The app's own settings first, then the name a person may
                    give the connection. */}
                {!nameFirst && labelField}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </fieldset>
        {error &&
          (testError?.code === "SERVER_NO_TLS" ? (
            // A server setting to change, not a failure: the same amber
            // view, with the SSL guide, as the connection card shows.
            <div tabIndex={-1} ref={focusOnMount}>
              <ConnectionTestResult pending={false} error={testError} />
            </div>
          ) : (
            <div
              role="alert"
              tabIndex={-1}
              ref={focusOnMount}
              className="space-y-1 text-sm text-destructive dark:text-destructive-foreground break-words"
            >
              <p>{error}</p>
              <p>Review the connection details above, then save and retry.</p>
            </div>
          ))}
        <Button
          type="submit"
          aria-live="polite"
          className="min-h-11 w-full"
          loading={busy || (hasInput && reading)}
          disabled={!hasInput || busy || reading}
        >
          {progressLabel ??
            (submitting
              ? onSaved
                ? "Saving connection…"
                : "Connecting…"
              : hasInput && reading
                ? "Loading saved settings…"
                : error
                  ? "Save and retry"
                  : `Connect ${app.name}`)}
        </Button>
        {alternateGroup && (
          <p className="text-center text-xs text-muted-foreground dark:text-foreground/70">
            <button
              type="button"
              disabled={busy}
              className="underline decoration-muted-foreground/40 underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/60"
              onClick={() => {
                setActiveGroup(alternateGroup);
                // Another form: what was read was for the first one.
                markEdited(fields.map((f) => f.name));
                setValues(initialValues(fields));
              }}
            >
              Use {groupLabel(alternateGroup)} instead
            </button>
          </p>
        )}
        {onBack && (
          <p className="text-center text-xs text-muted-foreground dark:text-foreground/70">
            <button
              type="button"
              disabled={busy}
              className="underline decoration-muted-foreground/40 underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/60"
              onClick={onBack}
            >
              Use OAuth instead
            </button>
          </p>
        )}
      </form>
    </ConnectLayout>
  );
};

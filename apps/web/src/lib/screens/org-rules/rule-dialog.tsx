"use client";

import { useState } from "react";
import { Ban, Check, Hand, Lock } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { Switch } from "@onecli/ui/components/switch";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { useCreateOrgRule } from "@/hooks/use-v2-org-rules";
import { useVaultNames } from "@/hooks/use-v2-activity";
import { newIdempotencyKey } from "@/lib/api/idempotency-key";
import type { OrgRule, OrgRuleUpdate } from "@/lib/api/v2-org-rules";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { useFeatureGate } from "@/lib/feature-gate";
import { AppSelect } from "@/lib/policy-editor/_components/app-select";
import { AppToolsPicker } from "@/lib/policy-editor/_components/app-tools-picker";
import {
  DOES,
  DOES_LABEL,
  EMPTY_FORM,
  LIMIT_MAX,
  WINDOWS,
  keptLimit,
  limitShown,
  appliesEditable,
  appliesTo,
  createBody,
  formOf,
  formProblems,
  targetEditable,
  targetsText,
  updateBody,
  type Does,
  type AppliesTo,
  type RequestsTo,
  type RuleForm,
} from "./rule-words";
import { ruleWriteProblem } from "./rule-writes";
import { VaultPicker } from "./vault-picker";

const DOES_ICON = { allow: Check, ask: Hand, never: Ban } as const;

/** The plan feature a rule's limit needs. */
const LIMIT_FEATURE = "policy.rate_limit";

/** Under the choice: what it does, and that Allow never opens more. */
export const DOES_NOTE: Record<Does, string> = {
  allow:
    "Allow only carries a rate limit. It never opens what a service's permission blocks.",
  ask: "A person approves each matching request first.",
  never: "Matching requests are refused.",
};

export interface RuleDialogProps {
  /** null: New rule. A rule: edit it (saving asks to confirm first). */
  rule: OrgRule | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Edit only: the change to confirm. The dialog has already closed. */
  onSave: (rule: OrgRule, body: OrgRuleUpdate) => void;
}

/** "New rule" and "Edit rule", over `/v2/org/rules`. */
export const RuleDialog = ({
  rule,
  open,
  onOpenChange,
  onSave,
}: RuleDialogProps) => {
  const createRule = useCreateOrgRule();
  const featureGate = useFeatureGate();
  // On a plan without limits a rule's limit can be kept or turned off, but
  // not set or changed: the server refuses any limit it is sent.
  const limitLocked = featureGate.isLocked(LIMIT_FEATURE);
  const [form, setForm] = useState<RuleForm>(() =>
    rule ? formOf(rule) : EMPTY_FORM,
  );
  const [tried, setTried] = useState(false);
  // One key per dialog: a second click or a retry makes one rule. A new
  // key after a success, so the next rule is its own request.
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);

  const drawsTarget = rule === null || targetEditable(rule);
  const writesApplies = rule === null || appliesEditable(rule);
  const checks = { target: drawsTarget, applies: writesApplies };
  const problems = formProblems(form, checks);
  const vaults = useVaultNames();
  const vaultNames = new Map(
    (vaults.data ?? []).map(({ id, name }) => [id, name]),
  );
  const shown = tried ? problems : {};
  const sendError = createRule.isError
    ? ruleWriteProblem(createRule.error, "create")
    : null;

  const set = (next: Partial<RuleForm>) =>
    setForm((current) => ({ ...current, ...next }));

  const close = (next: boolean) => {
    if (createRule.isPending) return;
    if (!next) createRule.reset();
    onOpenChange(next);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (Object.keys(problems).length > 0 || createRule.isPending) return;
    if (rule) {
      onOpenChange(false);
      onSave(rule, updateBody(form, checks, rule));
      return;
    }
    createRule
      .mutateAsync({ body: createBody(form), idempotencyKey })
      .then(() => {
        setIdempotencyKey(newIdempotencyKey());
        createRule.reset();
        onOpenChange(false);
      })
      // The refusal is drawn from `createRule.error` below.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{rule ? "Edit rule" : "New rule"}</DialogTitle>
          <DialogDescription>
            It applies on top of each service&apos;s permission.
          </DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={submit} className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label htmlFor="rule-name">Name</Label>
            <Input
              id="rule-name"
              value={form.name}
              maxLength={255}
              aria-invalid={shown.name ? true : undefined}
              aria-describedby={shown.name ? "rule-name-problem" : undefined}
              onChange={(e) => set({ name: e.target.value })}
            />
            {shown.name ? (
              <p id="rule-name-problem" className="text-destructive text-sm">
                {shown.name}
              </p>
            ) : null}
          </div>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">Requests to</legend>
            {drawsTarget ? (
              <>
                <ToggleGroup
                  type="single"
                  variant="segmented"
                  value={form.requestsTo}
                  aria-label="Requests to"
                  onValueChange={(value: string) => {
                    if (value === "host" || value === "app")
                      set({ requestsTo: value satisfies RequestsTo });
                  }}
                >
                  <ToggleGroupItem value="host">Host and path</ToggleGroupItem>
                  <ToggleGroupItem value="app">App and tool</ToggleGroupItem>
                </ToggleGroup>
                {form.requestsTo === "host" ? (
                  <div className="grid gap-2 sm:grid-cols-[1fr_1fr]">
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="rule-host" className="sr-only">
                        Host
                      </Label>
                      <Input
                        id="rule-host"
                        placeholder="api.example.com"
                        className="font-mono"
                        value={form.host}
                        aria-invalid={shown.host ? true : undefined}
                        onChange={(e) => set({ host: e.target.value })}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="rule-path" className="sr-only">
                        Path
                      </Label>
                      <Input
                        id="rule-path"
                        placeholder="/v1/* (any path when empty)"
                        className="font-mono"
                        value={form.path}
                        onChange={(e) => set({ path: e.target.value })}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <AppSelect
                      id="rule-app"
                      value={form.provider}
                      invalid={Boolean(shown.provider)}
                      onChange={(provider) => set({ provider, tools: [] })}
                    />
                    {form.provider ? (
                      <AppToolsPicker
                        provider={form.provider}
                        value={form.tools}
                        onChange={(tools) => set({ tools })}
                      />
                    ) : null}
                  </div>
                )}
                {shown.host || shown.provider ? (
                  <p className="text-destructive text-sm">
                    {shown.host ?? shown.provider}
                  </p>
                ) : null}
              </>
            ) : (
              <p className="text-muted-foreground text-sm">
                <span className="text-foreground font-mono">
                  {rule ? targetsText(rule) : null}
                </span>
                <span className="mt-1 block">
                  Made elsewhere. Saving keeps it as it is.
                </span>
              </p>
            )}
          </fieldset>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">Applies to</legend>
            {writesApplies ? (
              <>
                <ToggleGroup
                  type="single"
                  variant="segmented"
                  value={form.appliesTo}
                  aria-label="Applies to"
                  onValueChange={(value: string) => {
                    if (value === "every" || value === "chosen")
                      set({ appliesTo: value satisfies AppliesTo });
                  }}
                >
                  <ToggleGroupItem value="every">Every vault</ToggleGroupItem>
                  <ToggleGroupItem value="chosen">
                    Chosen vaults
                  </ToggleGroupItem>
                </ToggleGroup>
                {form.appliesTo === "chosen" ? (
                  <VaultPicker
                    vaults={vaults.data ?? []}
                    value={form.vaultIds}
                    loading={vaults.isPending}
                    failed={vaults.isError}
                    invalid={Boolean(shown.vaults)}
                    onChange={(vaultIds) => set({ vaultIds })}
                  />
                ) : null}
                {shown.vaults ? (
                  <p className="text-destructive text-sm">{shown.vaults}</p>
                ) : null}
              </>
            ) : (
              <p className="text-muted-foreground text-sm">
                <span className="text-foreground">
                  {rule ? appliesTo(rule, vaultNames) : null}
                </span>
                <span className="mt-1 block">
                  Made elsewhere. Saving keeps it as it is.
                </span>
              </p>
            )}
          </fieldset>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">Does</legend>
            <ToggleGroup
              type="single"
              variant="segmented"
              value={form.does}
              aria-label="Does"
              onValueChange={(value: string) => {
                const does = DOES.find((one) => one === value);
                if (does) set({ does });
              }}
            >
              {DOES.map((does) => {
                const Icon = DOES_ICON[does];
                return (
                  <ToggleGroupItem key={does} value={does}>
                    <Icon aria-hidden="true" />
                    {DOES_LABEL[does]}
                  </ToggleGroupItem>
                );
              })}
            </ToggleGroup>
            <p className="text-muted-foreground text-sm">
              {DOES_NOTE[form.does]}
            </p>
          </fieldset>

          {limitShown(form.does) ? (
            <fieldset className="flex flex-col gap-2">
              <legend className="sr-only">Limit</legend>
              <div className="flex items-center gap-2">
                <Switch
                  id="rule-limit"
                  checked={form.limitOn}
                  aria-describedby={limitLocked ? "rule-limit-lock" : undefined}
                  onCheckedChange={(limitOn) => {
                    if (limitOn && featureGate.guard(LIMIT_FEATURE)) return;
                    set({ limitOn });
                  }}
                />
                <Label htmlFor="rule-limit" className="gap-1.5">
                  Limit how often
                  {limitLocked ? (
                    <Lock
                      className="text-muted-foreground size-3.5"
                      aria-hidden="true"
                    />
                  ) : null}
                </Label>
              </div>
              {limitLocked ? (
                <p className="text-muted-foreground text-sm">
                  <span id="rule-limit-lock">
                    {form.limitOn
                      ? featureGate.words.limitKept
                      : featureGate.words.limitLocked}
                  </span>{" "}
                  <button
                    type="button"
                    className="text-foreground focus-visible:ring-ring decoration-foreground/30 hover:decoration-foreground rounded-sm underline underline-offset-4 transition-colors outline-none focus-visible:ring-2"
                    onClick={() => featureGate.guard(LIMIT_FEATURE)}
                  >
                    {featureGate.words.seeOptions}
                  </button>
                </p>
              ) : null}
              {form.limitOn ? (
                <>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={LIMIT_MAX}
                      step={1}
                      aria-label="Requests"
                      aria-invalid={shown.limit ? true : undefined}
                      disabled={limitLocked}
                      className="w-32"
                      value={form.limit}
                      onChange={(e) => set({ limit: e.target.value })}
                    />
                    <Select
                      value={form.window}
                      disabled={limitLocked}
                      onValueChange={(value) => {
                        const window = WINDOWS.find((one) => one === value);
                        if (window) set({ window });
                      }}
                    >
                      <SelectTrigger aria-label="Per" className="w-36">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WINDOWS.map((window) => (
                          <SelectItem key={window} value={window}>
                            per {window}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {shown.limit ? (
                    <p className="text-destructive text-sm">{shown.limit}</p>
                  ) : null}
                  <p className="text-muted-foreground text-sm">
                    Over the limit, a request is refused and costs no credit.
                    Counted for each agent session.
                  </p>
                </>
              ) : null}
            </fieldset>
          ) : form.does === "ask" ? (
            <p className="text-muted-foreground text-sm">
              A limit applies to Allow rules.
              {keptLimit(form)
                ? ` This rule keeps its limit of ${keptLimit(form)}.`
                : null}
            </p>
          ) : null}

          {sendError ? (
            <p role="alert" className="text-destructive text-sm">
              {sendError.message}
              <RequestIdLine requestId={sendError.requestId} />
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={createRule.isPending}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button type="submit" loading={createRule.isPending}>
              {rule
                ? "Save rule"
                : createRule.isPending
                  ? "Creating…"
                  : "Create rule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

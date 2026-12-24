"use client";

import { useId, useState } from "react";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import type { KeeperConnectMethod } from "@onecli/api/services/external-source-service";
import {
  ConnectSourceForm,
  type ConnectFormProps,
} from "./connect-source-form";
import { KEEPER_METHOD_WORDS } from "./source-words";

/** The methods in the order they are offered. */
export const KEEPER_METHODS = [
  "one_time_token",
  "base64",
  "json",
] as const satisfies readonly KeeperConnectMethod[];

const isKeeperMethod = (value: string): value is KeeperConnectMethod =>
  KEEPER_METHODS.some((method) => method === value);

/**
 * Connects Keeper Security with a Secrets Manager application: its
 * one-time access token, or its configuration as base64 or as JSON. The
 * method is picked, never guessed from what was typed.
 */
export const ConnectKeeperSecurityForm = (props: ConnectFormProps) => {
  const id = useId();
  const [method, setMethod] = useState<KeeperConnectMethod>("one_time_token");
  const words = KEEPER_METHOD_WORDS[method];

  return (
    <ConnectSourceForm
      {...props}
      provider="keepersecurity"
      field={{ label: words.label, placeholder: words.placeholder }}
      fieldKey={method}
      inputOf={(value) => ({ provider: "keepersecurity", method, value })}
      before={
        <div className="grid gap-2">
          <Label htmlFor={`${id}-method`}>Configuration method</Label>
          <Select
            value={method}
            onValueChange={(next) => {
              if (isKeeperMethod(next)) setMethod(next);
            }}
          >
            <SelectTrigger id={`${id}-method`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KEEPER_METHODS.map((m) => (
                <SelectItem key={m} value={m}>
                  {KEEPER_METHOD_WORDS[m].option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      }
    />
  );
};

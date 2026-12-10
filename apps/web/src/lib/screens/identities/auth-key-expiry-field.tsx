"use client";

import { useId } from "react";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import {
  AUTH_KEY_EXPIRY_OPTIONS,
  isAuthKeyExpiryChoice,
  type AuthKeyExpiryChoice,
} from "./identity-words";

export interface AuthKeyExpiryFieldProps {
  /** The field's label: whose end it is. */
  label: string;
  value: AuthKeyExpiryChoice;
  onChange: (value: AuthKeyExpiryChoice) => void;
}

/** When an auth key ends: 30 days, 90 days or one year. It always ends. */
export const AuthKeyExpiryField = ({
  label,
  value,
  onChange,
}: AuthKeyExpiryFieldProps) => {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        onValueChange={(next) => {
          if (isAuthKeyExpiryChoice(next)) onChange(next);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {AUTH_KEY_EXPIRY_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
};

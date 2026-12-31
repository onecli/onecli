"use client";

import {
  Box,
  Calendar,
  Code,
  CreditCard,
  Database,
  FileText,
  FolderLock,
  KeyRound,
  Link,
  Link2,
  List,
  type LucideIcon,
  Mail,
  MapPin,
  Phone,
  Server,
  StickyNote,
  Terminal,
  Timer,
  Type,
  UserRound,
} from "lucide-react";
import type { SourceEntry } from "@/lib/api/v2-sources";
import { BrowsePickerDialog, type BrowseLevel } from "./browse-picker-dialog";
import type { SourcePickerProps } from "./source-picker-props";

const LEVELS = [
  {
    noun: "vaults",
    part: "vault",
    empty: "No vaults. Give the service account access to one.",
  },
  { noun: "items", part: "item", empty: "This vault has no items." },
  { noun: "fields", part: "field", empty: "This item has no fields." },
] as const satisfies readonly BrowseLevel[];

// The row's glyph follows the item category and the field type (the
// 1Password SDK's words), so the list reads at a glance.
const ICONS: Record<string, LucideIcon> = {
  Login: UserRound,
  Password: KeyRound,
  ApiCredentials: Code,
  SecureNote: StickyNote,
  Document: FileText,
  Database: Database,
  Server: Server,
  SshKey: Terminal,
  Email: Mail,
  CreditCard: CreditCard,
  Concealed: KeyRound,
  Text: Type,
  Url: Link,
  Totp: Timer,
  Phone: Phone,
  CreditCardNumber: CreditCard,
  CreditCardType: CreditCard,
  Date: Calendar,
  MonthYear: Calendar,
  Address: MapPin,
  Reference: Link2,
  Menu: List,
};

/** The first word of an entry's detail is its category or field type. */
const iconOf = (entry: SourceEntry): LucideIcon => {
  if (entry.kind === "folder") return FolderLock;
  const kind = entry.detail?.split(/[\s·]+/)[0] ?? "";
  return ICONS[kind] ?? (entry.kind === "field" ? Type : Box);
};

/** Picks a 1Password field by drilling vault, item, field. */
export const OnePasswordPickerDialog = (props: SourcePickerProps) => (
  <BrowsePickerDialog
    {...props}
    provider="onepassword"
    title="Use a 1Password field"
    description="Pick a vault, an item and a field."
    levels={LEVELS}
    scheme="op://"
    iconOf={iconOf}
  />
);

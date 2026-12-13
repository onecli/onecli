import { redirect } from "next/navigation";

/** The account's old audit log. The log is gone from the account, so an old
 *  link opens the account itself. */
export default function AccountAuditLogsPage() {
  redirect("/account");
}

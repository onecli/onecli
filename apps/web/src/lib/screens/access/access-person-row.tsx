import { Badge } from "@onecli/ui/components/badge";
import { PersonInitials } from "@/lib/components/person-initials";

export interface AccessPersonRowProps {
  name: string | null;
  email: string;
  /** Every way this person can use the vault, a small badge each. */
  ways: readonly string[];
}

/**
 * One person on a vault's Access page: their initials, their name (or
 * their email when they have none), their email under it, and the ways
 * they can use the vault. The name keeps 10rem: where the ways do not fit
 * beside it, they go to the next line instead of squeezing it.
 */
export const AccessPersonRow = ({
  name,
  email,
  ways,
}: AccessPersonRowProps) => (
  <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
    <PersonInitials name={name} email={email} />
    <div className="min-w-0 flex-1 basis-40">
      <p className="truncate text-sm font-medium">{name ?? email}</p>
      {name ? (
        <p className="text-muted-foreground truncate text-xs">{email}</p>
      ) : null}
    </div>
    <ul aria-label="Ways in" className="flex flex-wrap gap-1.5">
      {ways.map((way) => (
        <li key={way}>
          <Badge variant="outline">{way}</Badge>
        </li>
      ))}
    </ul>
  </li>
);

export interface FixedFieldProps {
  /** The field's word. */
  label: string;
  /** What it is, with nothing to pick. */
  value: string;
}

/** A field with one possible value, in the same short row as a pick: the
 *  word, then the value, named and not a menu. */
export const FixedField = ({ label, value }: FixedFieldProps) => (
  <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
    <span className="text-sm font-medium">{label}</span>
    <span className="min-w-0 truncate text-sm" title={value}>
      {value}
    </span>
  </div>
);

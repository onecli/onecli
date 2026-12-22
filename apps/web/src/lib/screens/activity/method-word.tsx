/** A request's HTTP method at the head of its mono line ("GET /user"):
 *  the line's own type, set apart by weight and the full text colour. */
export const MethodWord = ({ method }: { method: string }) => (
  <span className="text-foreground font-semibold" translate="no">
    {method}
  </span>
);

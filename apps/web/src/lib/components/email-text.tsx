export interface EmailTextProps {
  email: string;
}

/**
 * An email address that may wrap after its "@", where a reader expects it,
 * rather than one letter from its end. Only there: a line breaks at the
 * last place that fits, so a break before each dot as well would split
 * the domain instead. Its parent's `wrap-anywhere` still breaks a part too
 * long for any line. The text is unchanged for copying and for a screen
 * reader.
 */
export const EmailText = ({ email }: EmailTextProps) => {
  const at = email.lastIndexOf("@");
  if (at < 1) return <>{email}</>;
  return (
    <>
      {email.slice(0, at + 1)}
      <wbr />
      {email.slice(at + 1)}
    </>
  );
};

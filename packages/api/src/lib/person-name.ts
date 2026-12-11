/** The name a person is shown by: their name, else their email. */
export const shownPerson = (user: {
  name: string | null;
  email: string;
}): string => user.name?.trim() || user.email;

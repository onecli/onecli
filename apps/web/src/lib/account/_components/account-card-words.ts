/** The account cards' fixed words, shared by each card and its skeleton,
 *  so the skeleton is the card's own size. */
export const PASSWORD_CARD_WORDS = {
  title: "Password",
  description: "Changing it signs out every other session.",
  current: "Current password",
  next: "New password",
  submit: "Change password",
} as const;

export const DELETE_ACCOUNT_WORDS = {
  title: "Delete account",
  body: "Permanently delete your account and every organization only you belong to, with its vaults. You leave shared organizations, and the vaults you made there that no one else uses are deleted.",
  action: "Delete account",
} as const;

/** The account page's sections: a title and a muted line each. */
export const ACCOUNT_SECTION_WORDS = {
  you: {
    title: "You",
    line: "Your name, and the email you sign in with.",
  },
  signIn: { title: "Sign-in", line: "How you sign in to OneCLI." },
  dangerZone: { title: "Danger zone", line: "This cannot be undone." },
} as const;

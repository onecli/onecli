/** What a page is for, said by the "?" beside its title. Two short
 *  sentences at most: the note opens by itself on a first visit. */
export const PAGE_ABOUT = {
  sessions:
    "A session lets an agent use the services you pick, without seeing their credentials.",
  services:
    "The keys and apps your agents can use. Agents never see the credentials.",
  access: "Who can use this vault: people, and machines that start sessions.",
  "secret-managers":
    "Keys can read their value from a secret manager. OneCLI stores no copy.",
  vault:
    "A vault keeps keys and apps together. Agents reach them through sessions.",
} as const;

export type PageAboutId = keyof typeof PAGE_ABOUT;

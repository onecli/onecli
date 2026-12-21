import type { PickableService } from "../session-service-words";

/**
 * How a command or a prompt names a vault and its services. Only words a
 * shell cannot misread and an agent cannot take for more to do: a name
 * another member typed goes in only when it is one plain word, else the
 * id stands in for it.
 */

/** A word a shell takes as it is, which `--services` cannot read as a
 *  flag, a list or "all". */
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/;

const plain = (word: string | null | undefined): word is string =>
  typeof word === "string" && PLAIN.test(word) && word.toLowerCase() !== "all";

/** The vault by its slug (letters, digits and dashes), else its id. */
export const vaultRef = (vault: { id: string; slug: string | null }): string =>
  plain(vault.slug) ? vault.slug : vault.id;

/** What a ref is matched against: the vault's own services. */
export type RefService = Pick<PickableService, "id" | "kind" | "app" | "name">;

/**
 * One service as the CLI finds it (`onecli run --services`, `onecli
 * sessions create --services`), which matches an id, then an exact name,
 * then an app: its name when that is plain and no other service has it,
 * else its app ("github", "anthropic") when no other service is of that
 * app or has it as its name, else its id. A name or app that is some
 * service's id is never used, as the CLI would take it for that id.
 */
export const serviceRef = (
  service: RefService,
  own: readonly RefService[],
): string => {
  const { name, app } = service;
  const isId = (word: string) => own.some((other) => other.id === word);
  if (
    plain(name) &&
    !isId(name) &&
    own.filter((other) => other.name === name).length === 1
  )
    return name;
  if (
    plain(app) &&
    !isId(app) &&
    own.filter((other) => other.app === app).length === 1 &&
    !own.some((other) => other.name === app)
  )
    return app;
  return service.id;
};

/**
 * The services, as `--services` takes them: null for every one of them
 * (the CLI's default, which also gives the services shared with the
 * vault), else their refs in the order given. `complete` says `own` is
 * every one of the vault's own services. When it is not (the list stopped
 * at the most a session takes), a name or an app may also be a service
 * nobody was shown, or that service's id, so each is named by its id.
 */
export const serviceRefs = (
  picked: readonly RefService[] | "all",
  own: readonly RefService[],
  complete: boolean,
): string[] | null =>
  picked === "all"
    ? null
    : picked.map((service) =>
        complete ? serviceRef(service, own) : service.id,
      );

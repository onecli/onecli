import type { AppPermissionDefinition } from "../apps/app-permissions/types";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";

/**
 * The ids of the catalog tools a request falls under, by the matcher the
 * policy evaluator uses. For tests that pin which tool covers which endpoint.
 */
export const catalogToolsFor =
  (def: AppPermissionDefinition) =>
  (method: string, host: string, path: string): string[] =>
    def.groups
      .flatMap((group) => group.tools.map((tool) => tool.id))
      .filter((id) =>
        appTargetMatches(
          { method, host, path, hasInjections: true, isLlmHost: false },
          def.provider,
          [id],
          null,
          false,
        ),
      );

export interface TenantScope {
  workspaceId?: string;
  organizationId?: string;
}

/** One vault, with the organization it is in. */
export interface VaultScope {
  workspaceId: string;
  organizationId: string;
}

export const scopeWhere = (scope: TenantScope) => {
  if (scope.workspaceId && scope.organizationId) {
    return {
      OR: [
        { workspaceId: scope.workspaceId },
        {
          organizationId: scope.organizationId,
          scope: "organization" as const,
        },
      ],
    };
  }
  if (scope.organizationId) {
    return {
      organizationId: scope.organizationId,
      scope: "organization" as const,
    };
  }
  if (scope.workspaceId) {
    return { workspaceId: scope.workspaceId };
  }
  throw new Error("TenantScope must have workspaceId or organizationId");
};

export const scopeCreate = (scope: TenantScope) => {
  if (scope.workspaceId && scope.organizationId) {
    throw new Error(
      "Cannot create a resource with both workspaceId and organizationId",
    );
  }
  if (scope.organizationId) {
    return {
      organizationId: scope.organizationId,
      scope: "organization" as const,
    };
  }
  if (scope.workspaceId) {
    return { workspaceId: scope.workspaceId, scope: "workspace" as const };
  }
  throw new Error("TenantScope must have workspaceId or organizationId");
};

export const scopeOwnership = (scope: TenantScope, id: string) => {
  if (scope.organizationId) {
    return {
      id,
      organizationId: scope.organizationId,
      scope: "organization" as const,
    };
  }
  if (scope.workspaceId) {
    return { id, workspaceId: scope.workspaceId };
  }
  throw new Error("TenantScope must have workspaceId or organizationId");
};

export const appConfigKey = (scope: TenantScope, provider: string) => {
  if (scope.organizationId) {
    return {
      organizationId_provider: {
        organizationId: scope.organizationId,
        provider,
      },
    };
  }
  if (scope.workspaceId) {
    return {
      workspaceId_provider: { workspaceId: scope.workspaceId, provider },
    };
  }
  throw new Error("TenantScope must have workspaceId or organizationId");
};

export const isOrgScope = (scope: TenantScope): boolean =>
  !!scope.organizationId && !scope.workspaceId;

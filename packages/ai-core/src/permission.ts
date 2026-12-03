/**
 * Permission engine skeleton.
 *
 * Default policy: read-only tools inside the workspace are allowed; writes
 * and executes require explicit approval. Nothing here assumes a UI; the
 * host renders the approval prompt however it likes.
 */

export type ToolKind = 'read' | 'write' | 'execute';
export type PermissionScope = 'workspace' | 'outside-workspace';

export interface PermissionRequest {
  readonly tool: ToolKind;
  readonly scope: PermissionScope;
  /** Human-readable summary shown to the approver. */
  readonly summary: string;
  /** Relative paths affected, if any. */
  readonly paths?: readonly string[];
}

export type PermissionDecision =
  | { readonly status: 'allow' }
  | { readonly status: 'deny'; readonly reason: string }
  | { readonly status: 'ask' };

export interface PermissionPolicy {
  decide(request: PermissionRequest): PermissionDecision;
}

const DEFAULT_POLICY: PermissionPolicy = {
  decide(request) {
    if (request.scope === 'outside-workspace') {
      return { status: 'ask' };
    }
    switch (request.tool) {
      case 'read':
        return { status: 'allow' };
      case 'write':
      case 'execute':
        return { status: 'ask' };
    }
  },
};

export class PermissionEngine {
  private readonly policy: PermissionPolicy;
  constructor(policy: PermissionPolicy = DEFAULT_POLICY) {
    this.policy = policy;
  }

  decide(request: PermissionRequest): PermissionDecision {
    const decision = this.policy.decide(request);
    // Workspace Trust-like restriction: outside-workspace requests can never
    // be auto-allowed by the default policy.
    return decision;
  }
}

export function defaultPermissionPolicy(): PermissionPolicy {
  return DEFAULT_POLICY;
}

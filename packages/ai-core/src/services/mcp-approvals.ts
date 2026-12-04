/**
 * Approval registry for MCP (Model Context Protocol) servers used by the
 * agent runtime. This models approval state only — there is no network
 * client here.
 *
 * Policy: read kinds against paths that resolve inside a workspace root are
 * allowed by default; everything else (writes, executes, outside-workspace
 * reads) requires an explicit, non-expired grant. TTL is checked lazily via
 * Date.now; there are no timers or background processes. Every decision,
 * grant, and revocation is recorded on the append-only audit log.
 */

import path from 'node:path';
import type { AppendOnlyAuditLog } from '../audit.ts';
import { redactSecrets } from '../redact.ts';

export type McpAccessKind = 'read' | 'write' | 'execute';

export interface McpServerRegistration {
  readonly id: string;
  readonly label: string;
  readonly servers: readonly string[];
  readonly kind: McpAccessKind;
  readonly allowedPaths?: readonly string[];
  readonly description?: string;
}

export interface McpApprovalSummary {
  readonly id: string;
  readonly label: string;
  readonly kind: McpAccessKind;
  readonly serverCount: number;
  readonly granted: boolean;
  readonly expiresAt?: string;
}

interface GrantRecord {
  readonly approverId: string;
  readonly grantedAt: number;
  readonly expiresAt: number;
}

export class McpApprovals {
  private readonly audit: AppendOnlyAuditLog;
  private readonly workspaceRoots: readonly string[];
  private readonly registrations = new Map<string, McpServerRegistration>();
  private readonly grants = new Map<string, GrantRecord>();

  constructor(audit: AppendOnlyAuditLog, workspaceRoots: readonly string[] = []) {
    this.audit = audit;
    this.workspaceRoots = workspaceRoots.map(root => path.resolve(root));
  }

  register(servers: readonly McpServerRegistration[]): void {
    const pending = new Map<string, McpServerRegistration>();
    for (const registration of servers) {
      const id = registration.id?.trim() ?? '';
      if (id === '') {
        throw new Error('mcp-approvals: registration id must not be empty');
      }
      if (pending.has(id) || this.registrations.has(id)) {
        throw new Error(`mcp-approvals: duplicate registration id: ${id}`);
      }
      if (!Array.isArray(registration.servers) || registration.servers.length === 0) {
        throw new Error(`mcp-approvals: registration ${id} must list at least one server`);
      }
      pending.set(id, { ...registration, id });
    }
    for (const [id, registration] of pending) {
      this.registrations.set(id, registration);
    }
  }

  isAllowed(serverId: string, kind: McpAccessKind, resolvedPath?: string): boolean {
    const registration = this.registrations.get(serverId);
    if (registration === undefined) {
      this.audit.record({
        kind: 'permission.decision',
        summary: redactSecrets(`mcp decision deny server=${serverId} kind=${kind} reason=unregistered`),
        data: { serverId, kind, allowed: false },
      });
      return false;
    }

    let inside: boolean;
    if (resolvedPath !== undefined) {
      inside = this.isUnderWorkspaceRoot(resolvedPath);
      if (inside && registration.allowedPaths !== undefined && registration.allowedPaths.length > 0) {
        inside = registration.allowedPaths.some(allowed => this.pathsOverlap(allowed, resolvedPath));
      }
    } else {
      inside = this.workspaceRoots.length > 0 && (registration.allowedPaths === undefined || registration.allowedPaths.length === 0);
    }

    const allowed = kind === 'read' ? inside : this.currentGrant(serverId) !== null;

    this.recordDecision(serverId, kind, allowed, allowed ? 'granted' : 'denied');
    return allowed;
  }

  grant(serverId: string, approverId: string, ttlSeconds: number): boolean {
    if (!this.registrations.has(serverId)) {
      this.audit.record({
        kind: 'permission.decision',
        summary: redactSecrets(`mcp grant rejected server=${serverId} reason=unregistered`),
        data: { serverId, accepted: false },
      });
      return false;
    }
    const approver = approverId.trim();
    if (approver === '') {
      this.audit.record({
        kind: 'permission.decision',
        summary: redactSecrets(`mcp grant rejected server=${serverId} reason=empty-approver`),
        data: { serverId, accepted: false },
      });
      return false;
    }
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0) {
      this.audit.record({
        kind: 'permission.decision',
        summary: redactSecrets(`mcp grant rejected server=${serverId} reason=invalid-ttl`),
        data: { serverId, accepted: false },
      });
      return false;
    }
    const now = Date.now();
    const grant: GrantRecord = {
      approverId: approver,
      grantedAt: now,
      expiresAt: now + Math.floor(ttlSeconds * 1000),
    };
    this.grants.set(serverId, grant);
    this.audit.record({
      kind: 'permission.decision',
      summary: redactSecrets(`mcp grant accepted server=${serverId} approver=${approver} ttl=${ttlSeconds}s`),
      data: { serverId, accepted: true, ttlSeconds: Math.floor(ttlSeconds) },
    });
    return true;
  }

  revoke(serverId: string): boolean {
    const existed = this.grants.delete(serverId);
    this.audit.record({
      kind: 'permission.decision',
      summary: redactSecrets(`mcp revoke server=${serverId} removed=${existed}`),
      data: { serverId, revoked: existed },
    });
    return existed;
  }

  list(): McpApprovalSummary[] {
    const summaries: McpApprovalSummary[] = [];
    for (const [id, registration] of this.registrations) {
      const grant = this.currentGrant(id);
      const base: McpApprovalSummary = {
        id: redactSecrets(id),
        label: redactSecrets(registration.label),
        kind: registration.kind,
        serverCount: registration.servers.length,
        granted: grant !== null,
      };
      summaries.push(grant !== null ? { ...base, expiresAt: new Date(grant.expiresAt).toISOString() } : base);
    }
    return summaries;
  }

  private currentGrant(serverId: string): GrantRecord | null {
    const grant = this.grants.get(serverId);
    if (grant === undefined) return null;
    if (Date.now() >= grant.expiresAt) {
      this.grants.delete(serverId);
      return null;
    }
    return grant;
  }

  private isUnderWorkspaceRoot(candidate: string): boolean {
    const absolute = path.resolve(candidate);
    for (const root of this.workspaceRoots) {
      const relative = path.relative(root, absolute);
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return true;
      }
    }
    return false;
  }

  private pathsOverlap(allowed: string, candidate: string): boolean {
    const allowedAbs = path.resolve(allowed);
    const candidateAbs = path.resolve(candidate);
    const relative = path.relative(allowedAbs, candidateAbs);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  private recordDecision(serverId: string, kind: McpAccessKind, allowed: boolean, reason: string): void {
    this.audit.record({
      kind: 'permission.decision',
      summary: redactSecrets(`mcp decision ${allowed ? 'allow' : 'deny'} server=${serverId} kind=${kind} reason=${reason}`),
      data: { serverId, kind, allowed },
    });
  }
}

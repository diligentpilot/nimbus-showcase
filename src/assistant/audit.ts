import type { Risk, Role } from './types.js';

export interface AuditRecord {
  ts: string;
  workspaceId: string;
  userId: string;
  role: Role;
  conversationId: string;
  toolCallId: string;
  tool: string;
  risk: Risk | 'unknown';
  outcome: 'ok' | 'error' | 'denied' | 'invalid_args' | 'pending_approval' | 'approved_executed' | 'rejected' | 'timeout' | 'unknown_tool' | 'expired';
  argsPreview: string; // redacted + capped
  durationMs: number;
  error?: string;
}

/** Every tool call yields exactly one record. Backend 2 can implement this over a table (see docs/team/assistant-contract.md). */
export interface AuditSink {
  record(r: AuditRecord): Promise<void> | void;
}

export class InMemoryAuditSink implements AuditSink {
  records: AuditRecord[] = [];
  record(r: AuditRecord) { this.records.push(r); }
}

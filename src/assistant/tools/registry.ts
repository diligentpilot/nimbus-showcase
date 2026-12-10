import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Engine } from '../../engine.js';
import type { WorkspaceRuntime } from '../../runtime/workspaces.js';
import type { Block } from '../blocks.js';
import { parseBlock } from '../blocks.js';
import { groupOf } from './catalog.js';
import type { AuditRecord } from '../audit.js';
import type { TurnTool } from '../engine/tools.js';
import type { GtmRepo } from '../repo.js';
import { redactDeep, type UntrustedSource } from '../safety.js';
import type { AssistantServices } from '../services.js';
import { roleAtLeast, type Risk, type Role, type ToolContext as TurnToolContext } from '../types.js';
import type { Db } from '../../db.js';

// The tool registry (unit 4.2). A ToolDef is the single description of a tool: what it does, how risky it is, who may use it, whether a
// human must approve it, and the code. `buildTurnTools` turns the registry into the engine's TurnTools for ONE request (one user, one
// workspace, one role). Everything a tool can touch comes through `ToolContext`; tenant data only through `ctx.repo` (scoped) or a
// ScopedDb. Tools never see another workspace.

/** Raised by a tool for an expected failure. The message is shown to the model, so it must be plain and must not leak other tenants. */
export class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly auditOutcome?: AuditRecord['outcome']) { super(message); this.name = 'ToolError'; }
}
/** Cross-workspace ids and missing ids look identical. */
export const notFound = (what: string) => new ToolError('not_found', `${what} not found.`);
export const refused = (message: string) => new ToolError('refused', message, 'denied');

export interface ToolContext {
  db: Db;
  workspaceId: string;
  userId: string;
  role: Role;
  signal: AbortSignal;
  conversationId: string;
  now: () => Date;
  repo: GtmRepo;
  services: AssistantServices;
  /** The workspace's engine (policy gate, approvals, sends). Throws a ToolError when the runtime is not available. */
  engine: () => Promise<Engine>;
  runtime: () => Promise<WorkspaceRuntime>;
  /** Show a card next to this tool call. Validated against the block schema. */
  emitBlock: (block: Block) => void;
  /** What this request (one turn) created; used to stop the assistant approving what it just drafted. */
  turn: TurnScope;
  guard: ApprovalGuardLike;
}

export interface TurnScope {
  /** engine `approvals` row ids created by `request_approval` in this request. */
  createdApprovals: Set<number>;
  /** Identifies this request in the persisted guard record. */
  turnId?: string;
  /** A tool in this request returned outsider-written text (lead replies, CSV cells, web research). Memory saved after that is stored as unverified. */
  sawOutsiderText?: boolean;
  /** job_update, job_close or retry_step ran in this request (the route checks that a turn that took action also kept the ledger). */
  jobUpdated?: boolean;
  /** report_gap flagged a capability gap in this request (the owner was told once). */
  flagged?: boolean;
  /** Research: this request's own quick-lookup id when the scope has no turnId, and how many lists extract_list picked out in it. */
  researchQuickId?: string;
  extractLists?: number;
}

/**
 * The self-approval rule. The assistant proposes, a human approves. `request_approval` records the id it created in the turn scope;
 * if `approve_item` for that same id is parked in the SAME turn ("the same pending batch": the model drafted it and asked to approve
 * it in one breath, so the owner would be approving a draft they have not looked at), the id is flagged here. When the owner's
 * decision later reaches `approve_item`, it refuses once (the card from `request_approval` has been shown by then); a fresh
 * `approve_item` in a later turn is an ordinary owner-approved action. The flag is per server process and per workspace.
 */
export interface ApprovalGuardLike {
  /** `request_approval` queued an engine draft (recorded with its conversation and turn). */
  created(ws: string, id: number, info: { conversationId: string; turnId?: string; userId: string }): void | Promise<void>;
  flag(ws: string, id: number): void | Promise<void>;
  /** Returns true (and clears the flag) when this id was flagged. */
  consume(ws: string, id: number): boolean | Promise<boolean>;
  isFlagged(ws: string, id: number): boolean | Promise<boolean>;
}

/** In-memory guard (unit tests). The server uses the persisted one (persist.ts), so the rule survives a restart. */
export class ApprovalGuard implements ApprovalGuardLike {
  private flagged = new Set<string>();
  private k = (ws: string, id: number) => `${ws}|${id}`;
  created() { /* nothing to remember: the in-memory rule only needs flag() */ }
  flag(ws: string, id: number) { this.flagged.add(this.k(ws, id)); }
  consume(ws: string, id: number): boolean { return this.flagged.delete(this.k(ws, id)); }
  isFlagged(ws: string, id: number) { return this.flagged.has(this.k(ws, id)); }
}

export interface ToolDef<I extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: I;
  risk: Risk;
  /** A human must decide before it runs. Required for outbound and irreversible. */
  needsApproval: boolean;
  /** Lowest role that may use it. Reads may be viewer; anything above read needs member or more. */
  minRole: Role;
  pack: string;
  /** Result keys (any depth) that hold outsider-written text, mapped to their source. Those values reach the model wrapped as untrusted. */
  untrusted?: Record<string, UntrustedSource>;
  /** Set false for a tool whose untrusted keys are the owner's own saved notes (recall), so reading them does not mark the turn as having seen outsider text. */
  readsOutsiderText?: boolean;
  /** One plain line for the owner ("Approve the WhatsApp to Asha"). */
  summarize?: (args: z.infer<I>) => string;
  summarizeResult?: (data: any) => string;
  timeoutMs?: number;
  /** Runs when the model's call is parked for approval (nothing has run). */
  onPark?: (args: z.infer<I>, c: { workspaceId: string; turn: TurnScope; guard: ApprovalGuardLike }) => void | Promise<void>;
  /** Runs when the call is parked for approval: emit cards that explain what approving does (nothing is changed). */
  describe?: (args: z.infer<I>, ctx: ToolContext) => void | Promise<void>;
  execute: (args: z.infer<I>, ctx: ToolContext) => Promise<unknown>;
}

/** Helper that keeps `args` typed from the zod schema. */
export const defineTool = <I extends z.ZodType>(def: ToolDef<I>): ToolDef => def as unknown as ToolDef;

const NAME = /^[a-z][a-z0-9_]{2,47}$/;

export class ToolRegistry {
  private m = new Map<string, ToolDef>();

  register(def: ToolDef): this {
    if (!NAME.test(def.name)) throw new Error(`tool name "${def.name}" must be snake_case, 3-48 chars`);
    if (this.m.has(def.name)) throw new Error(`duplicate tool name "${def.name}"`);
    if (!def.description?.trim()) throw new Error(`tool "${def.name}" needs a description`);
    if (!def.pack) throw new Error(`tool "${def.name}" needs a pack`);
    if ((def.risk === 'outbound' || def.risk === 'irreversible') && def.needsApproval !== true) {
      throw new Error(`tool "${def.name}" is ${def.risk}: it must set needsApproval`);
    }
    if (def.risk !== 'read' && !roleAtLeast(def.minRole, 'member')) throw new Error(`tool "${def.name}" is ${def.risk}: minRole must be member or higher`);
    if (def.risk === 'read' && def.minRole !== 'viewer' && !roleAtLeast(def.minRole, 'viewer')) throw new Error(`tool "${def.name}" has an unknown minRole`);
    this.m.set(def.name, def);
    return this;
  }

  registerAll(defs: ToolDef[]): this { for (const d of defs) this.register(d); return this; }
  get(name: string) { return this.m.get(name); }
  has(name: string) { return this.m.has(name); }
  list(): ToolDef[] { return [...this.m.values()]; }
  names(): string[] { return [...this.m.keys()]; }
  byPack(pack: string): ToolDef[] { return this.list().filter((t) => t.pack === pack); }
  /** The tools a role may use. */
  forRole(role: Role): ToolDef[] { return this.list().filter((t) => roleAtLeast(role, t.minRole)); }
}

export interface ToolBuildContext {
  db: Db;
  workspaceId: string;
  userId: string;
  role: Role;
  repo: GtmRepo;
  services: AssistantServices;
  getEngine?: () => Promise<Engine>;
  getRuntime?: () => Promise<WorkspaceRuntime>;
  /** Extra sink for emitted blocks (tests); the turn's own sink is used when it runs the tool. */
  onBlock?: (block: Block, tool: string) => void;
  guard?: ApprovalGuardLike;
  /** Per-request state shared by every tool built here. */
  turn?: TurnScope;
}

const unavailable = () => new ToolError('unavailable', 'That is not available right now.');

/**
 * Registry -> the engine's TurnTools for one request. Tools above the caller's role are not offered at all (and refuse if called).
 * Each built tool: re-validates args, checks the role, redacts secrets from what it returns (the engine then wraps untrusted keys and caps
 * the result at 6k characters), turns tool blocks into events, and leaves the single audit record to the engine (which writes exactly one
 * per call: ok, denied, invalid_args, error, timeout, or pending_approval then approved_executed/rejected).
 */
export function buildTurnTools(registry: ToolRegistry, c: ToolBuildContext): TurnTool[] {
  const guard = c.guard ?? c.services.guard ?? new ApprovalGuard();
  const turn: TurnScope = c.turn ?? { createdApprovals: new Set(), turnId: randomUUID() };
  const mkCtx = (def: ToolDef, base: TurnToolContext): ToolContext => ({
    db: c.db, workspaceId: c.workspaceId, userId: base.userId, role: base.role, signal: base.signal, conversationId: base.conversationId, now: base.now,
    repo: c.repo, services: c.services,
    engine: async () => { const g = base.getEngine ?? c.getEngine; if (!g) throw unavailable(); return g(); },
    runtime: async () => { const g = base.getRuntime ?? c.getRuntime; if (!g) throw unavailable(); return g(); },
    emitBlock: (b) => {
      const v = parseBlock(b);
      if (!v.ok) return; // a malformed card is dropped; the tool result still carries the facts
      base.emitBlock?.(v.block);
      c.onBlock?.(v.block, def.name);
    },
    turn, guard,
  });
  return registry.forRole(c.role).map((def): TurnTool => ({
    name: def.name,
    ...(groupOf(def.name) ? { group: groupOf(def.name)! } : {}),
    description: def.description,
    risk: def.risk,
    inputSchema: def.input,
    needsApproval: def.needsApproval,
    minRole: def.minRole,
    ...(def.timeoutMs ? { timeoutMs: def.timeoutMs } : {}),
    ...(def.untrusted ? { untrustedKeys: def.untrusted } : {}),
    ...(def.summarize ? { summarize: (a: unknown) => def.summarize!(a as never) } : {}),
    ...(def.summarizeResult ? { summarizeResult: def.summarizeResult } : {}),
    onPark: async (args, info) => { await def.onPark?.(args, { workspaceId: info.workspaceId, turn, guard }); },
    ...(def.describe ? { describe: async (args: unknown, base: TurnToolContext) => {
      const parsed = def.input.safeParse(args);
      if (!parsed.success || base.workspaceId !== c.workspaceId || !roleAtLeast(base.role, def.minRole)) return;
      await def.describe!(parsed.data, mkCtx(def, base));
    } } : {}),
    execute: async (args: unknown, base: TurnToolContext) => {
      if (base.workspaceId !== c.workspaceId) throw new ToolError('forbidden', 'This request does not belong to that workspace.', 'denied');
      if (!roleAtLeast(base.role, def.minRole)) throw new ToolError('forbidden', `Your role cannot use ${def.name}.`, 'denied');
      const parsed = def.input.safeParse(args);
      if (!parsed.success) {
        throw new ToolError('invalid_args', `Invalid arguments: ${parsed.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, 'invalid_args');
      }
      const ctx = mkCtx(def, base);
      const result = await def.execute(parsed.data, ctx);
      if (def.untrusted && def.readsOutsiderText !== false) turn.sawOutsiderText = true;
      return redactDeep(result);
    },
  }));
}

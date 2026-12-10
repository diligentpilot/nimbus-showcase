import { existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ChannelAdapter } from '../types.js';
import { createBaileysAdapter, type BaileysAdapter, type BaileysOpts } from './baileys.js';
import { FakeAdapter } from './fake.js';

/**
 * WhatsApp "linked phone" pairing for one workspace (unit 3.3). The UI starts pairing, polls for the QR string to render and the
 * connection status, and can disconnect. Implementations never start anything by themselves: only `start()` (an explicit pair
 * request) opens a session; a session that was paired earlier is resumed lazily by `adapterFor()` when the workspace's channels
 * are built.
 */
export type PairingStatus = 'not_connected' | 'waiting' | 'connected';
export interface PairingState {
  status: PairingStatus;
  /** The current QR payload while waiting for a scan (render it as a QR code), else null. */
  qr: string | null;
  /** Masked linked number, e.g. "••••3210", once connected. */
  number: string | null;
}
export interface PairingManager {
  /** Start pairing (idempotent while a pairing is already waiting or connected). */
  start(workspaceId: string): Promise<PairingState>;
  state(workspaceId: string): PairingState;
  /** Log the linked device out locally and delete the stored session. */
  disconnect(workspaceId: string): Promise<void>;
  /** A stored session exists for this workspace. */
  hasSession(workspaceId: string): boolean;
  /** The Baileys-backed adapter for a workspace with a session (resuming it if needed), else null. */
  adapterFor(workspaceId: string): ChannelAdapter | null;
  stopAll(): Promise<void>;
}

export const NOT_CONNECTED: PairingState = { status: 'not_connected', qr: null, number: null };
const maskNumber = (n: string | null) => (n ? `••••${n.slice(-4)}` : null);
const safeId = (ws: string) => ws.replace(/[^A-Za-z0-9_-]/g, '_');

export interface BaileysPairingOpts {
  /** Root directory; each workspace gets its own auth-state directory below it. */
  rootDir: string;
  /** A message arrived on a workspace's linked phone. */
  onInbound: (workspaceId: string, m: { phone: string; text: string; messageId?: string; name?: string }) => void | Promise<void>;
  /** A message the owner typed on a workspace's linked phone. */
  onOwnerMessage?: (workspaceId: string, m: { phone: string; text: string; messageId?: string }) => void | Promise<void>;
  /** Called whenever a workspace's status may have changed (the caller invalidates cached channel adapters). */
  onChange?: (workspaceId: string) => void;
  env?: NodeJS.ProcessEnv;
  /** test seam: forwarded to the Baileys adapter (no real connection in tests) */
  baileys?: Partial<BaileysOpts>;
}

/** The real implementation: wraps the existing Baileys adapter, one auth-state directory per workspace. Nothing runs until start(). */
export function createBaileysPairingManager(o: BaileysPairingOpts): PairingManager {
  const live = new Map<string, BaileysAdapter>();
  const dirOf = (ws: string) => path.join(o.rootDir, safeId(ws));
  const hasSession = (ws: string) => existsSync(path.join(dirOf(ws), 'creds.json'));

  function numberOf(ws: string): string | null {
    try {
      const creds = JSON.parse(readFileSync(path.join(dirOf(ws), 'creds.json'), 'utf8'));
      const m = /^(\d{6,15})/.exec(String(creds?.me?.id ?? ''));
      return m ? m[1]! : null;
    } catch { return null; }
  }

  function create(ws: string): BaileysAdapter {
    const a = createBaileysAdapter({ ...(o.env ?? {}), BAILEYS_AUTH_DIR: dirOf(ws) } as NodeJS.ProcessEnv, {
      ...o.baileys,
      onInbound: (m) => o.onInbound(ws, m),
      ...(o.onOwnerMessage ? { onOwnerMessage: (m) => o.onOwnerMessage!(ws, m) } : {}),
      onQr: () => o.onChange?.(ws),
    });
    live.set(ws, a);
    return a;
  }

  function state(ws: string): PairingState {
    const a = live.get(ws);
    if (!a) return NOT_CONNECTED;
    const s = a.status();
    if (s === 'open') return { status: 'connected', qr: null, number: maskNumber(numberOf(ws)) };
    if (s === 'connecting') return { status: 'waiting', qr: a.qr(), number: null };
    return NOT_CONNECTED; // closed or logged out
  }

  return {
    async start(ws) {
      const cur = live.get(ws);
      if (cur && (cur.status() === 'open' || cur.status() === 'connecting')) return state(ws);
      if (cur) { await cur.stop().catch(() => undefined); live.delete(ws); }
      mkdirSync(dirOf(ws), { recursive: true });
      const a = create(ws);
      await a.start();
      o.onChange?.(ws);
      return state(ws);
    },
    state,
    async disconnect(ws) {
      const a = live.get(ws);
      live.delete(ws);
      if (a) await a.stop().catch((e) => console.error('[pairing] stop failed:', String(e)));
      try { rmSync(dirOf(ws), { recursive: true, force: true }); } catch (e) { console.error('[pairing] could not clear session:', String(e)); }
      o.onChange?.(ws);
    },
    hasSession,
    adapterFor(ws) {
      const cur = live.get(ws);
      if (cur) return cur.status() === 'logged_out' ? null : cur;
      if (!hasSession(ws)) return null;
      const a = create(ws); // resume a session paired earlier
      void a.start().catch((e) => console.error('[pairing] resume failed:', String(e)));
      return a;
    },
    async stopAll() {
      await Promise.all([...live.values()].map((a) => a.stop().catch(() => undefined)));
      live.clear();
    },
  };
}

/** In-memory manager for tests and test mode: no Baileys, no files, no network. `scan()` stands in for the phone. */
export function createFakePairingManager(): PairingManager & { scan(ws: string, number?: string): void; qrCount(ws: string): number; sent(ws: string): FakeAdapter } {
  const st = new Map<string, PairingState>();
  const counts = new Map<string, number>();
  const adapters = new Map<string, FakeAdapter>();
  return {
    async start(ws) {
      const cur = st.get(ws);
      if (cur && cur.status !== 'not_connected') return cur;
      const n = (counts.get(ws) ?? 0) + 1;
      counts.set(ws, n);
      const s: PairingState = { status: 'waiting', qr: `fake-qr-${safeId(ws)}-${n}`, number: null };
      st.set(ws, s);
      return s;
    },
    state: (ws) => st.get(ws) ?? NOT_CONNECTED,
    async disconnect(ws) { st.delete(ws); adapters.delete(ws); },
    hasSession: (ws) => st.get(ws)?.status === 'connected',
    adapterFor(ws) {
      if (st.get(ws)?.status !== 'connected') return null;
      let a = adapters.get(ws);
      if (!a) { a = new FakeAdapter('whatsapp'); adapters.set(ws, a); }
      return a;
    },
    async stopAll() { st.clear(); },
    scan(ws, number = '919800003210') { st.set(ws, { status: 'connected', qr: null, number: maskNumber(number) }); },
    qrCount: (ws) => counts.get(ws) ?? 0,
    sent: (ws) => { let a = adapters.get(ws); if (!a) { a = new FakeAdapter('whatsapp'); adapters.set(ws, a); } return a; },
  };
}

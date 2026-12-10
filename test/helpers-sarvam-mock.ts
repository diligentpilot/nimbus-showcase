import http from 'node:http';

/**
 * A LOCAL mock of Sarvam's voice APIs (unit 7.1). Sarvam behaviour is verified ONLY against this: the shapes below follow Sarvam's documentation as far as it is
 * known (instant outbound returns attempt_id; campaigns return campaign_id; a streamed cohort returns cohort_id; webhooks carry attempt_id, status or
 * connectivity_status, completion_status, interaction_transcript[].en_text, final/output_agent_variables and our user_identifier), and nothing here proves the
 * real service agrees (see docs/team/VOICE.md, "UNVERIFIED"). Listens on 127.0.0.1 in 18400-18499 only; never reaches the network.
 */
export interface MockRequest { method: string; path: string; body: any; key: string | undefined }
export interface MockSarvam {
  port: number;
  /** Value for SARVAM_API_BASE. */
  url: string;
  requests: MockRequest[];
  /** Requests whose path ends with the suffix, e.g. 'cohorts/stream', 'campaigns', 'outbounds', 'status'. */
  of(suffix: string): MockRequest[];
  /** Make the next request whose path ends with `suffix` answer with this HTTP status (once). */
  failNext(suffix: string, status?: number, body?: unknown): void;
  /** Ids of rows the mock should report as rejected in the next cohort response. */
  rejectNext(refs: string[]): void;
  /** Only this key is accepted (others get 401). */
  apiKeys: Set<string>;
  close(): Promise<void>;
}

export async function startMockSarvam(opts: { apiKeys?: string[] } = {}): Promise<MockSarvam> {
  const requests: MockRequest[] = [];
  const fails: { suffix: string; status: number; body: unknown }[] = [];
  let reject: string[] = [];
  let n = 0;
  const apiKeys = new Set(opts.apiKeys ?? ['sk-platform-test']);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]!;
      let body: any = undefined;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined; } catch { /* not json */ }
      const key = req.headers['x-api-key'] as string | undefined;
      requests.push({ method: req.method ?? '', path, body, key });
      const send = (status: number, b: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (!key || !apiKeys.has(key)) return send(401, { error: { code: 'unauthorized', message: 'bad api key' } });
      const fi = fails.findIndex((f) => path.endsWith(f.suffix));
      if (fi >= 0) { const f = fails.splice(fi, 1)[0]!; return send(f.status, f.body); }
      const m = /^\/api\/(outbounds|scheduling)\/v1\/orgs\/([^/]+)\/workspaces\/([^/]+)\/(.+)$/.exec(path);
      if (!m) return send(404, { error: 'not found' });
      const [, api, , , rest] = m as unknown as [string, string, string, string, string];
      if (api === 'outbounds' && rest === 'outbounds' && req.method === 'POST') return send(200, { attempt_id: `att_${++n}`, status: 'queued' });
      if (api === 'scheduling' && rest === 'campaigns' && req.method === 'POST') return send(200, { campaign_id: `cmp_${++n}`, status: 'scheduled' });
      if (api === 'scheduling' && /^campaigns\/[^/]+\/cohorts\/stream$/.test(rest) && req.method === 'POST') {
        const rejected = reject; reject = [];
        return send(200, { cohort_id: `coh_${++n}`, status: 'processing', ...(rejected.length ? { rejected_users: rejected.map((r) => ({ user_identifier: r, reason: 'invalid number' })) } : {}) });
      }
      if (api === 'scheduling' && /^campaigns\/[^/]+\/status$/.test(rest) && req.method === 'PUT') return send(200, { status: ({ pause: 'paused', resume: 'running', cancel: 'cancelled' } as Record<string, string>)[String(body?.action)] ?? 'unknown' });
      return send(404, { error: 'not found' });
    });
  });
  let port = 0;
  for (let p = 18400; p < 18500 && !port; p++) {
    await new Promise<void>((resolve) => {
      server.once('error', () => resolve());
      server.listen(p, '127.0.0.1', () => { port = p; resolve(); });
    });
  }
  if (!port) throw new Error('no free port in 18400-18499 for the mock Sarvam server');
  return {
    port, url: `http://127.0.0.1:${port}`, requests, apiKeys,
    of: (suffix) => requests.filter((r) => r.path.endsWith(suffix)),
    failNext: (suffix, status = 500, body = { error: { code: 'boom', message: 'mock failure' } }) => void fails.push({ suffix, status, body }),
    rejectNext: (refs) => { reject = refs; },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

/** The webhook payload Sarvam documents for a finished campaign call (UNVERIFIED field names, see docs/team/VOICE.md). */
export function callWebhook(o: {
  ref?: string; attemptId?: string; status?: string; completion?: string; durationSec?: number;
  lines?: [role: 'agent' | 'user', text: string][]; vars?: Record<string, string>; metadata?: Record<string, string>;
}): Record<string, unknown> {
  const lines = o.lines ?? [['agent', 'Namaste, this is an AI assistant calling about your appointment.'], ['user', 'Yes, tomorrow works for me.']];
  return {
    attempt_id: o.attemptId ?? `att_${Math.random().toString(16).slice(2, 10)}`,
    campaign_id: 'cmp_x',
    connectivity_status: o.status ?? 'connected',
    completion_status: o.completion ?? 'completed',
    duration: o.durationSec ?? 42,
    ...(o.ref ? { user_identifier: o.ref } : {}),
    metadata: { source: 'gtm-agents', ...(o.metadata ?? {}) },
    interaction_transcript: lines.map(([role, t], i) => ({ turn: i + 1, role, en_text: t, text: t })),
    final_agent_variables: { ...(o.vars ?? {}) },
    output_agent_variables: { ...(o.vars ?? {}) },
  };
}

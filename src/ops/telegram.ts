import type { Engine } from '../engine.js';

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

export interface TelegramClient {
  sendMessage(text: string, buttons?: { text: string; data: string }[][]): Promise<void>;
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<any[]>;
  answerCallback(id: string, text: string): Promise<void>;
  clearButtons(chatId: number | string, messageId: number): Promise<void>;
  chatId: string;
}

export function createTelegram(env: Env, fetchImpl: FetchLike = fetch): TelegramClient | null {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return null;
  const base = `https://api.telegram.org/bot${token}`;
  async function call(method: string, body: unknown, signal?: AbortSignal) {
    const res = await fetchImpl(`${base}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) throw new Error(`telegram ${method} failed: ${res.status} ${j.description ?? ''}`);
    return j.result;
  }
  return {
    chatId,
    async sendMessage(text, buttons) {
      await call('sendMessage', {
        chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true,
        ...(buttons ? { reply_markup: { inline_keyboard: buttons.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
      });
    },
    async getUpdates(offset, timeoutSec, signal) {
      return (await call('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] }, signal)) ?? [];
    },
    async answerCallback(id, text) { await call('answerCallbackQuery', { callback_query_id: id, text: text.slice(0, 190) }); },
    async clearButtons(chat, messageId) {
      await call('editMessageReplyMarkup', { chat_id: chat, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    },
  };
}

/**
 * The `notify` function for Engine. Approval notifications ("Approval #12 needed ...") get
 * Approve / Reject inline buttons. Falls back to console.log without Telegram config.
 */
export function makeNotifier(env: Env, fetchImpl: FetchLike = fetch): (text: string) => Promise<void> {
  const tg = createTelegram(env, fetchImpl);
  return async (text: string) => {
    if (!tg) { console.log(`[notify] ${text}`); return; }
    try {
      const m = /^Approval #(\d+) needed/.exec(text);
      const buttons = m
        ? [[{ text: 'Approve', data: `approve:${m[1]}` }, { text: 'Reject', data: `reject:${m[1]}` }]]
        : undefined;
      await tg.sendMessage(m ? `${text}\n\nEdit: /edit ${m[1]} <new text>` : text, buttons);
    } catch (e) {
      console.error('[notify] telegram send failed:', String(e), '\n', text);
    }
  };
}

/** Handle one Telegram update. Exported for tests. Ignores anything not from TELEGRAM_CHAT_ID. */
export async function handleTelegramUpdate(update: any, engine: Engine, tg: TelegramClient): Promise<void> {
  const cb = update.callback_query;
  if (cb) {
    if (String(cb.message?.chat?.id) !== String(tg.chatId)) return;
    const m = /^(approve|reject):(\d+)$/.exec(cb.data ?? '');
    if (!m) { await tg.answerCallback(cb.id, 'Unknown action'); return; }
    const id = Number(m[2]);
    const ok = m[1] === 'approve' ? await engine.approve(id) : await engine.reject(id);
    await tg.answerCallback(cb.id, ok ? (m[1] === 'approve' ? `Approved #${id}` : `Rejected #${id}`) : `#${id} already decided`);
    if (cb.message?.message_id) await tg.clearButtons(cb.message.chat.id, cb.message.message_id).catch(() => {});
    return;
  }
  const msg = update.message;
  if (!msg || String(msg.chat?.id) !== String(tg.chatId)) return;
  const text: string = (msg.text ?? '').trim();
  const edit = /^\/edit(?:@\w+)?\s+(\d+)\s+([\s\S]+)$/.exec(text);
  if (edit) {
    const id = Number(edit[1]);
    const row = (await engine.sdb.query(`SELECT draft FROM approvals WHERE workspace_id=$WS AND id=$1 AND status='pending'`, [id]))[0];
    if (!row) { await tg.sendMessage(`Approval #${id} not found or already decided.`); return; }
    const subject = row.draft?.subject as string | undefined;
    const ok = await engine.approve(id, { ...(subject ? { subject } : {}), body: edit[2]!.trim() });
    await tg.sendMessage(ok ? `Approved #${id} with your edited text.` : `#${id} already decided.`);
    return;
  }
  const simple = /^\/(approve|reject)(?:@\w+)?\s+(\d+)$/.exec(text);
  if (simple) {
    const id = Number(simple[2]);
    const ok = simple[1] === 'approve' ? await engine.approve(id) : await engine.reject(id);
    await tg.sendMessage(ok ? `${simple[1] === 'approve' ? 'Approved' : 'Rejected'} #${id}.` : `#${id} already decided.`);
    return;
  }
  if (text.startsWith('/')) await tg.sendMessage('Commands: /edit <id> <new text>, /approve <id>, /reject <id>. Or use the buttons.');
}

/** Long-poll getUpdates until the signal aborts. Errors back off and never throw. */
export async function startTelegramPolling(engine: Engine, env: Env, signal: AbortSignal, fetchImpl: FetchLike = fetch) {
  const tg = createTelegram(env, fetchImpl);
  if (!tg) return;
  let offset = 0;
  while (!signal.aborted) {
    try {
      const updates = await tg.getUpdates(offset, 25, signal);
      for (const u of updates) {
        offset = Math.max(offset, u.update_id + 1);
        try { await handleTelegramUpdate(u, engine, tg); } catch (e) { console.error('[telegram] update failed:', String(e)); }
      }
    } catch (e) {
      if (signal.aborted) return;
      console.error('[telegram] polling error:', String(e));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/**
 * Where a card button may take the owner: a known screen inside the app, nothing else. Mirrors isSafeAppHref in src/assistant/blocks.ts
 * (the server drops anything else; this is the second lock). Returns the router path without the /app prefix, or null.
 */
const KNOWN = /^\/app\/(?:|nimbus|home|agents(?:\/[A-Za-z0-9_-]{1,80})?|people(?:\/[A-Za-z0-9_-]{1,80})?|inbox|integrations|settings)\/?(?:\?open=(?:whatsapp|email|voice))?$/;
export function safeAppPath(href: unknown): string | null {
  if (typeof href !== 'string' || href.length > 200 || /[\\\s]|\.\./.test(href) || href.startsWith('//') || !KNOWN.test(href)) return null;
  return href.slice('/app'.length) || '/';
}

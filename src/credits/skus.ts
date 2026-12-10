// The billable things (SKUs). Codes are dotted and a variant falls back to its parent (`whatsapp.cloud.marketing` uses the
// `whatsapp.cloud` rate until it has its own). Adding a SKU: see docs/team/CREDITS.md. No database change is needed.
export interface Sku { code: string; unit: string; label: string; group: 'messages' | 'calls' | 'research' | 'ai' }

export const SKUS: Sku[] = [
  { code: 'email.send', unit: 'message', label: 'Email sent', group: 'messages' },
  { code: 'whatsapp.cloud', unit: 'message', label: 'WhatsApp message (official)', group: 'messages' },
  { code: 'whatsapp.linked', unit: 'message', label: 'WhatsApp message (linked phone)', group: 'messages' },
  { code: 'voice.call', unit: 'second', label: 'Call time', group: 'calls' },
  { code: 'search.places', unit: 'request', label: 'Business search', group: 'research' },
  { code: 'search.relevance', unit: 'lead', label: 'Search result check', group: 'research' },
  { code: 'enrich.website', unit: 'lead', label: 'Company website lookup', group: 'research' },
  { code: 'enrich.grounded', unit: 'lead', label: 'Company web search lookup', group: 'research' },
  { code: 'research.search', unit: 'search', label: 'Web search', group: 'research' },
  { code: 'research.page', unit: 'page', label: 'Page read', group: 'research' },
  { code: 'ai.llm', unit: 'token', label: 'AI work', group: 'ai' },
];

/** The code itself, then each parent: `a.b.c` gives `a.b.c`, `a.b`, `a`. */
export function skuChain(code: string): string[] {
  const parts = code.split('.');
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('.'));
}

export function skuOf(code: string, registry: Sku[] = SKUS): Sku | undefined {
  for (const c of skuChain(code)) {
    const s = registry.find((x) => x.code === c);
    if (s) return s;
  }
  return undefined;
}

/** Mail headers as a lower-cased name -> value map, from an object or a [{Name, Value}] list. Undefined when the provider sent none. */
export function mailHeaders(x: unknown): Record<string, string> | undefined {
  const pairs: [unknown, unknown][] = Array.isArray(x)
    ? x.map((h) => [(h as any)?.Name ?? (h as any)?.name, (h as any)?.Value ?? (h as any)?.value])
    : x && typeof x === 'object' ? Object.entries(x) : [];
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) if (typeof k === 'string' && (typeof v === 'string' || typeof v === 'number')) out[k.toLowerCase()] = String(v);
  return Object.keys(out).length ? out : undefined;
}

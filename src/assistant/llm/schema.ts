import { z } from 'zod';

/** zod -> JSON schema (input side), without the $schema key. */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const j = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete j.$schema;
  return j;
}

const GEMINI_DROP = new Set(['$schema', '$id', '$ref', '$defs', 'additionalProperties', 'default', 'examples', 'propertyNames', 'patternProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'title']);

/** Gemini function declarations accept an OpenAPI subset: strip keywords it rejects, fold const into enum. */
export function sanitizeForGemini(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeForGemini);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (GEMINI_DROP.has(k)) continue;
    if (k === 'const') { out.enum = [v]; continue; }
    if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, sanitizeForGemini(pv)]));
      continue;
    }
    out[k] = sanitizeForGemini(v);
  }
  // an object schema with no properties is rejected by Gemini
  if (out.type === 'object' && !out.properties) out.properties = {};
  return out;
}

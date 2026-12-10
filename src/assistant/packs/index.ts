import { ToolRegistry } from '../tools/registry.js';
import { corePack, utilityPack, type Pack } from './core.js';
import { gtmPack } from './gtm.js';

export type { Pack } from './core.js';
export const PACKS: Record<string, Pack> = { core: corePack, gtm: gtmPack };
export const DEFAULT_PACKS = ['core', 'gtm'];

/** Compose the packs enabled for a workspace (default core + gtm; the utility tools are always included) into one registry. Throws on a clash. */
export function composePacks(ids: string[] = DEFAULT_PACKS): { registry: ToolRegistry; packs: Pack[] } {
  const packs = [...new Set(ids)].map((id) => { const p = PACKS[id]; if (!p) throw new Error(`unknown pack "${id}"`); return p; });
  const registry = new ToolRegistry();
  for (const p of [...packs, utilityPack]) registry.registerAll(p.tools);
  return { registry, packs: [...packs, utilityPack] };
}

import type { Db } from '../db.js';
import { GooglePlacesSource, resolvePlacesApiKey, type GooglePlacesSourceOptions } from './places.js';

export * from './types.js';
export * from './places.js';
export * from './relevance.js';
export * from './dedupe.js';
export * from './contactability.js';
export * from './repo.js';

export async function createPlacesSourceForWorkspace(
  db: Db,
  workspaceId: string,
  env: Record<string, string | undefined>,
  opts: Omit<GooglePlacesSourceOptions, 'apiKey'> & { warn?: (m: string) => void } = {},
): Promise<{ source: GooglePlacesSource; keySource: 'workspace' | 'server' | null }> {
  const { warn, ...sourceOpts } = opts;
  const resolved = await resolvePlacesApiKey(db, workspaceId, env, warn);
  return {
    source: new GooglePlacesSource({
      ...sourceOpts,
      apiKey: resolved?.apiKey,
    }),
    keySource: resolved?.source ?? null,
  };
}

import type { SearchProvider, SearchResult } from '../../src/research/toolkit/provider.js';

type Script = Record<string, SearchResult[]> | ((query: string) => SearchResult[]);
type Opts = { place?: string; period?: string; signal?: AbortSignal };

/** Scripted search provider for tests: results per query, a call log, and an optional error to throw. */
export class FakeSearchProvider implements SearchProvider {
  readonly id = 'fake';
  readonly calls: { query: string; options?: Opts }[] = [];

  constructor(private readonly script: Script = {}, private readonly error?: Error) {}

  async search(query: string, o?: Opts): Promise<SearchResult[]> {
    this.calls.push({ query, options: o });
    if (this.error) throw this.error;
    return typeof this.script === 'function' ? this.script(query) : (this.script[query] ?? []);
  }
}

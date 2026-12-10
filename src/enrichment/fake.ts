import type { EnrichmentInput, EnrichmentProvider, ProviderResult, SourceMethod } from './types.js';

export interface FakeProviderOpts {
  name?: string;
  method?: SourceMethod;
  estimatedCostInr?: number;
  handler?: (input: EnrichmentInput) => Promise<ProviderResult> | ProviderResult;
}

/** Deterministic offline enrichment provider for tests. Never makes network calls. */
export class FakeEnrichmentProvider implements EnrichmentProvider {
  readonly name: string;
  readonly method: SourceMethod;
  readonly estimatedCostInr: number;
  readonly calls: EnrichmentInput[] = [];
  private handler: (input: EnrichmentInput) => Promise<ProviderResult> | ProviderResult;

  constructor(opts: FakeProviderOpts = {}) {
    this.name = opts.name ?? 'fake';
    this.method = opts.method ?? 'fake';
    this.estimatedCostInr = opts.estimatedCostInr ?? 0;
    this.handler = opts.handler ?? (() => ({ facts: [], costInr: this.estimatedCostInr }));
  }

  async enrich(input: EnrichmentInput): Promise<ProviderResult> {
    this.calls.push(input);
    return this.handler(input);
  }
}

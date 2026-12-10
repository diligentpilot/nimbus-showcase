-- 037 research credits: two per-unit rates for the shared research toolkit. UNVERIFIED estimates, like the rates in 023.
-- research.search: 15 credits (12 at the reported Google price, plus margin). research.page: 1 credit.
INSERT INTO credit_rates (id, sku, mode, millicredits_per_unit, multiplier, fx_inr_per_usd, effective_from) VALUES
  ('rate_research_search_1', 'research.search', 'per_unit', 15000, NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_research_page_1',   'research.page',   'per_unit',  1000, NULL, NULL, '2000-01-01T00:00:00Z')
ON CONFLICT (id) DO NOTHING;

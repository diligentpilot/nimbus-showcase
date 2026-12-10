// Spike question 3: production bundle size and a CPU-throttled sanity run. Usage: npm run build && npx vite preview --port 18462 & node scripts/spike-perf.mjs http://127.0.0.1:18462
import { chromium } from 'playwright-core';
import { readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const url = process.argv[2] ?? 'http://127.0.0.1:18462';
const files = readdirSync('dist/assets').filter((f) => /\.(js|css)$/.test(f));
const sizes = files.map((f) => { const b = readFileSync(`dist/assets/${f}`); return { f, kb: +(b.length / 1024).toFixed(1), gz: +(gzipSync(b).length / 1024).toFixed(1) }; }).sort((a, b) => b.gz - a.gz);
console.log('Largest assets (kB, gzip kB):'); sizes.slice(0, 7).forEach((s) => console.log(`  ${s.f}: ${s.kb} / ${s.gz}`));
console.log(`Total JS gzip: ${sizes.filter((s) => s.f.endsWith('.js')).reduce((n, s) => n + s.gz, 0).toFixed(1)} kB (all lazy chunks included)`);

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
for (const rate of [1, 4, 6]) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { localStorage.setItem('gtm.mock.session.v1', 'true'); sessionStorage.setItem('gtm.welcomed', '1'); });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  await page.addInitScript(() => {
    window.__long = [];
    new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(e.duration))).observe({ type: 'longtask', buffered: true });
  });
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Home' }).waitFor();
  const tHome = Date.now() - t0;
  const fcp = await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null);
  const loadLong = await page.evaluate(() => window.__long.slice());
  await page.evaluate(() => { window.__long.length = 0; });
  await page.getByRole('button', { name: /ask assistant/i }).click();
  const t1 = Date.now();
  await page.getByRole('button', { name: 'What is waiting for me?' }).click();
  await page.getByRole('button', { name: 'Approve and send' }).waitFor();
  const tCard = Date.now() - t1;
  const t2 = Date.now();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await page.getByText(/Reply to .* approved/).waitFor();
  const tApprove = Date.now() - t2;
  // a longer thread: 6 more turns
  for (let i = 0; i < 6; i++) {
    await page.getByLabel('Message the assistant').fill('find new leads');
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => document.querySelectorAll('section[aria-label="New and replied contacts"]').length >= n, i + 1, { timeout: 30000 });
  }
  const streamLong = await page.evaluate(() => window.__long.slice());
  const max = (a) => (a.length ? Math.round(Math.max(...a)) : 0);
  console.log(`CPU x${rate}: Home ready ${tHome} ms, FCP ${fcp ? Math.round(fcp) : 'n/a'} ms, long tasks at load ${loadLong.length} (max ${max(loadLong)} ms); first approval card ${tCard} ms; approve round trip ${tApprove} ms; during 7 streamed turns: ${streamLong.length} long tasks, max ${max(streamLong)} ms`);
  await ctx.close();
}
await browser.close();

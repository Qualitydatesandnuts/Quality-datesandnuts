// Lighthouse audits (performance, accessibility, best practices, SEO) of key
// pages, on mobile and desktop, against the local test server on :4100.
// Usage: node tests/lighthouse/run.mjs   (needs `node tests/support/serve.mjs` running)
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = 'http://localhost:4100';
const products = await (await fetch(`${BASE}/api/products`)).json();
const pages = { home: '/', shop: '/shop', product: `/product/${products[0].slug}`, checkout: '/checkout' };
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const outDir = 'tests/.tmp-data/lighthouse';
fs.mkdirSync(outDir, { recursive: true });

const results = [];
for (const [name, path] of Object.entries(pages)) {
  for (const form of ['mobile', 'desktop']) {
    const out = `${outDir}/${name}-${form}.json`;
    const args = ['node_modules/lighthouse/cli/index.js', BASE + path, '--quiet', '--output=json', `--output-path=${out}`,
      '--chrome-flags=--headless=new', '--only-categories=performance,accessibility,best-practices,seo'];
    if (form === 'desktop') args.push('--preset=desktop');
    execFileSync(process.execPath, args, { stdio: 'ignore', env: { ...process.env, CHROME_PATH: chrome } });
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    const score = (c) => Math.round(r.categories[c].score * 100);
    const failing = Object.values(r.audits)
      .filter((a) => a.score !== null && a.score < 0.9 && a.scoreDisplayMode !== 'informative' && a.scoreDisplayMode !== 'notApplicable' && a.scoreDisplayMode !== 'manual')
      .map((a) => `${a.id}${a.displayValue ? ` (${a.displayValue})` : ''}`);
    results.push({
      page: name, form,
      performance: score('performance'), accessibility: score('accessibility'), bestPractices: score('best-practices'), seo: score('seo'),
      LCP: r.audits['largest-contentful-paint'].displayValue, CLS: r.audits['cumulative-layout-shift'].displayValue, TBT: r.audits['total-blocking-time'].displayValue,
      failing,
    });
  }
}
fs.writeFileSync(`${outDir}/summary.json`, JSON.stringify(results, null, 2));
console.table(results.map(({ failing, ...r }) => r));
for (const r of results) console.log(`\n${r.page}/${r.form} below 90: ${r.failing.join(', ') || 'none'}`);

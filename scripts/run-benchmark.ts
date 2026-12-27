import path from 'path';
import fs from 'fs/promises';
import { cloneSite } from '../src/pipeline.js';
import { runJCodesMoreClone } from '../src/engines-runner/jcodesmore-runner.js';
import { runOgabrielClone } from '../src/engines-runner/ogabriel-runner.js';

const TARGET_URL = 'https://resturanto.webflow.io/';
const WORKSPACE_ROOT = path.resolve(process.cwd(), '..');

const DEST = {
  zeUncage: path.join(WORKSPACE_ROOT, 'uncager clone'),
  jcodesmore: path.join(WORKSPACE_ROOT, 'clone in JCodesMore'),
  ogabriel: path.join(WORKSPACE_ROOT, 'clone in ogabrielalonso'),
};

async function run() {
  const only = process.argv[2] || 'all';
  const summary: Record<string, unknown> = { targetUrl: TARGET_URL, startedAt: new Date().toISOString() };

  if (only === 'all' || only === 'ze-uncage') {
    console.log('\n=== [1/3] Running ZE-Uncage (Upgraded) ===');
    const t0 = Date.now();
    const res = await cloneSite(TARGET_URL, 'resturanto', {
      customOutputDir: DEST.zeUncage,
      format: 'html',
      maxPages: 12,
      respectRobots: false,
      cleanWatermarks: true,
    });
    summary.zeUncage = {
      durationSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
      outputDir: res.outputDir,
      pagesCount: Object.keys(res.pages).length,
      routes: Object.keys(res.pages),
      watermarkReport: res.watermarkReport,
    };
    console.log('ZE-Uncage Done:', JSON.stringify(summary.zeUncage, null, 2));
  }

  if (only === 'all' || only === 'jcodesmore') {
    console.log('\n=== [2/3] Running JCodesMore Cloner ===');
    const t0 = Date.now();
    const res = await runJCodesMoreClone(TARGET_URL, 'resturanto', {
      customOutputDir: DEST.jcodesmore,
      maxPages: 12,
      cleanWatermarks: true,
      onProgress: (ev) => {
        if (ev.kind === 'phase' || ev.kind === 'page' || ev.kind === 'warn' || ev.kind === 'error') {
          console.log(`  [${ev.kind}] ${ev.message}`);
        }
      },
    });
    summary.jcodesmore = {
      durationSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
      outputDir: res.outputDir,
      routesCount: res.routes.length,
      routes: res.routes,
      assetsDownloaded: res.assetsDownloaded,
      built: res.built,
      watermarkReport: res.watermarkReport,
    };
    console.log('JCodesMore Done:', JSON.stringify(summary.jcodesmore, null, 2));
  }

  if (only === 'all' || only === 'ogabriel') {
    console.log('\n=== [3/3] Running Ogabriel Cloner ===');
    const t0 = Date.now();
    const res = await runOgabrielClone(TARGET_URL, 'resturanto', {
      customOutputDir: DEST.ogabriel,
      maxPages: 12,
      cleanWatermarks: true,
      onProgress: (ev) => {
        if (ev.kind === 'phase' || ev.kind === 'page' || ev.kind === 'warn' || ev.kind === 'error') {
          console.log(`  [${ev.kind}] ${ev.message}`);
        }
      },
    });
    summary.ogabriel = {
      durationSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
      outputDir: res.outputDir,
      routesCount: res.routes.length,
      routes: res.routes,
      scriptsExecuted: res.scriptsExecuted,
      built: res.built,
      watermarkReport: res.watermarkReport,
    };
    console.log('Ogabriel Done:', JSON.stringify(summary.ogabriel, null, 2));
  }

  const reportPath = path.join(WORKSPACE_ROOT, 'ze-uncage-hub', `benchmark-${only}.json`);
  await fs.writeFile(reportPath, JSON.stringify(summary, null, 2), 'utf-8');
  console.log('\nSaved benchmark report to:', reportPath);
}

run().catch((err) => {
  console.error('Benchmark error:', err);
  process.exit(1);
});

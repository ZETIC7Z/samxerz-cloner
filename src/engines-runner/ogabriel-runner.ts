import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { chromium } from 'playwright-extra';
import * as cheerio from 'cheerio';
import type { ProgressHandler, ProgressEvent } from '../types.js';
import { sanitizeFileName } from '../constants.js';
import { cleanWatermarks, type WatermarkCleanReport } from '../watermark-cleaner.js';

export interface OgabrielOptions {
  customOutputDir?: string | undefined;
  maxPages?: number | undefined;
  cleanWatermarks?: boolean | undefined;
  skipBuild?: boolean | undefined;
  onProgress?: ProgressHandler | undefined;
}

export interface OgabrielResult {
  engine: 'ogabriel';
  outputDir: string;
  routes: string[];
  scriptsExecuted: string[];
  watermarkReport?: WatermarkCleanReport | undefined;
  built: boolean;
}

function runCommand(cmd: string, args: string[], cwd: string, onLine?: (line: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === 'win32',
      env: { ...process.env, CI: '1', NEXT_TELEMETRY_DISABLED: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => {
      const text = d.toString('utf-8');
      out += text;
      const line = text.trim().split(/\r?\n/).slice(-1)[0];
      if (line && onLine) onLine(line);
    });
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString('utf-8');
      err += text;
      const line = text.trim().split(/\r?\n/).slice(-1)[0];
      if (line && onLine) onLine(line);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}: ${(err || out).slice(-500)}`));
    });
  });
}

async function copyTemplate(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (['.git', 'node_modules', '.next', 'out'].includes(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyTemplate(src, dest);
    } else if (entry.isFile()) {
      await fs.copyFile(src, dest);
    }
  }
}

function routeToSlug(route: string): string {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (!clean) return 'index';
  return clean.replace(/\//g, '__');
}

export async function runOgabrielClone(
  targetUrl: string,
  outputName: string,
  options: OgabrielOptions = {}
): Promise<OgabrielResult> {
  const emit = (kind: ProgressEvent['kind'], message: string): void => {
    try { options.onProgress?.({ kind, message }); } catch { /* ignore */ }
  };

  const slug = sanitizeFileName(outputName) || 'cloned-site';
  const hubRoot = process.cwd();
  const templateDir = path.join(hubRoot, 'engines', 'ogabriel');
  const outputDir = options.customOutputDir
    ? path.resolve(options.customOutputDir)
    : path.join(hubRoot, 'output', `ogabriel-${slug}`);

  const baseUrlObj = new URL(targetUrl);
  const baseOrigin = baseUrlObj.origin;
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 8, 25));
  const scriptsExecuted: string[] = [];

  emit('phase', `[Ogabriel] Stamping website-cloner Next.js 16 scaffold into ${outputDir}`);
  await copyTemplate(templateDir, outputDir);

  const researchDir = path.join(outputDir, 'docs', 'research');
  const rawHtmlDir = path.join(researchDir, 'raw-html');
  await fs.mkdir(rawHtmlDir, { recursive: true });

  // Write Ogabriel's required .template-snapshot & SOURCE_URL contract
  await fs.writeFile(
    path.join(researchDir, '.template-snapshot'),
    `source_input=${targetUrl}\nslug=${slug}\ntimestamp=${new Date().toISOString()}\n`,
    'utf-8'
  );
  await fs.writeFile(path.join(outputDir, 'SOURCE_URL'), `${targetUrl}\n`, 'utf-8');

  // Step 1: Run Ogabriel's committed enumerate-routes.mjs
  emit('phase', '[Ogabriel] Running scripts/enumerate-routes.mjs');
  let discoveredRoutes: string[] = ['/'];
  try {
    await runCommand('node', ['scripts/enumerate-routes.mjs', '--origin', baseOrigin], outputDir, (l) => emit('info', l));
    scriptsExecuted.push('scripts/enumerate-routes.mjs');
    const routesTxt = await fs.readFile(path.join(researchDir, 'routes.txt'), 'utf-8').catch(() => '');
    const parsed = routesTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (parsed.length > 0) discoveredRoutes = parsed.slice(0, maxPages);
  } catch (e) {
    emit('warn', `[Ogabriel] enumerate-routes.mjs fallback to seed route: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Step 2: Capture raw HTML for each route via Playwright Chromium
  emit('phase', `[Ogabriel] Capturing hydrated HTML for ${discoveredRoutes.length} route(s)`);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const capturedRoutes: string[] = [];
  let homeHtmlAttrs: Record<string, string> = {};
  let homeBodyClass = '';
  let homeTitle = slug;
  let homeDescription = '';
  const googleFontLinks = new Set<string>();

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });

    const queue = [...discoveredRoutes];
    const visited = new Set<string>();

    while (queue.length > 0 && capturedRoutes.length < maxPages) {
      const route = queue.shift()!;
      if (visited.has(route)) continue;
      visited.add(route);

      const fullUrl = new URL(route, baseOrigin).href;
      emit('page', `[Ogabriel] Capturing ${route}`);
      const page = await context.newPage();
      try {
        const nav = await page.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (nav && !nav.ok()) {
          await page.close();
          continue;
        }
        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
        await page.evaluate(async () => { if (document.fonts) await document.fonts.ready; }).catch(() => {});
        await page.evaluate(async () => {
          const step = Math.max(300, Math.floor(window.innerHeight / 2));
          const maxH = () => Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0);
          let y = 0;
          const t0 = Date.now();
          while (y <= maxH() && y < 40000 && Date.now() - t0 < 3500) {
            window.scrollTo(0, y);
            window.dispatchEvent(new Event('scroll'));
            await new Promise((r) => setTimeout(r, 70));
            y += step;
          }
          window.scrollTo(0, 0);
        }).catch(() => {});

        const rawHtml = await page.content();
        const $ = cheerio.load(rawHtml);

        // Strip watermark badges & template promo buttons before slicing so componentized TSX is clean
        $('.w-webflow-badge, #__framer-badge-container, [id*="__framer-badge"], a[href*="utm_campaign=brandjs"], a[href*="webflow.com/templates"]').remove();
        $('a, button').each((_, el) => {
          const txt = $(el).text().replace(/\s+/g, ' ').trim();
          if (/^(copy this site|made in webflow|made in framer|buy now|more templates|get template|buy template)/i.test(txt)) {
            $(el).remove();
          }
        });

        // Normalize inline style background-image url(&quot;...&quot;) -> url(...) so componentize-routes never mangles quotes
        $('[style]').each((_, el) => {
          const st = $(el).attr('style');
          if (st && st.includes('url(')) {
            $(el).attr('style', st.replace(/url\(\s*(?:&quot;|"|')\s*([^"')&]+?)\s*(?:&quot;|"|')\s*\)/gi, 'url($1)'));
          }
        });

        // Collect real Google Fonts CSS stylesheets only (never bare preconnect origins like https://fonts.gstatic.com/)
        $('head link[rel="stylesheet"]').each((_, el) => {
          const href = $(el).attr('href');
          if (href && /(fonts\.googleapis\.com\/css|use\.typekit\.net)/i.test(href)) {
            googleFontLinks.add(href);
          }
        });

        // Discover additional internal links if sitemap was small
        if (queue.length + capturedRoutes.length < maxPages) {
          $('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return;
            try {
              const u = new URL(href, fullUrl);
              if (u.origin === baseOrigin && !/\.(pdf|png|jpg|jpeg|webp|svg|zip|mp4)$/i.test(u.pathname)) {
                const r = u.pathname || '/';
                if (!visited.has(r) && !queue.includes(r)) queue.push(r);
              }
            } catch { /* ignore */ }
          });
        }

        if (capturedRoutes.length === 0) {
          const htmlEl = $('html')[0];
          if (htmlEl && 'attribs' in htmlEl) {
            for (const [k, v] of Object.entries(htmlEl.attribs)) {
              homeHtmlAttrs[k] = v;
            }
          }
          homeBodyClass = $('body').attr('class') || '';
          homeTitle = $('title').text().trim() || slug;
          homeDescription = $('meta[name="description"]').attr('content') || '';
        }

        const routeSlug = routeToSlug(route);
        await fs.writeFile(path.join(rawHtmlDir, `${routeSlug}.html`), $.html(), 'utf-8');
        capturedRoutes.push(route);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }

  // Step 3: Run Ogabriel's committed css-collector.mjs
  emit('phase', '[Ogabriel] Running scripts/css-collector.mjs');
  await runCommand('node', ['scripts/css-collector.mjs', '--origin', baseOrigin, '--referer', baseOrigin], outputDir, (l) => emit('info', l));
  scriptsExecuted.push('scripts/css-collector.mjs');

  // Step 4: Run Ogabriel's committed extract-asset-urls.mjs
  emit('phase', '[Ogabriel] Running scripts/extract-asset-urls.mjs');
  await runCommand('node', ['scripts/extract-asset-urls.mjs', '--origin', baseOrigin], outputDir, (l) => emit('info', l));
  scriptsExecuted.push('scripts/extract-asset-urls.mjs');

  // Step 5: Run Ogabriel's committed download-assets.mjs on discovered assets (preserving origin pathname in public/)
  emit('phase', '[Ogabriel] Running scripts/download-assets.mjs');
  const assetUrlsPath = path.join(researchDir, 'asset-urls-all.txt');
  const rawAssetUrls = (await fs.readFile(assetUrlsPath, 'utf-8').catch(() => ''))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((u) => u && /^https?:\/\//i.test(u) && !/(google-analytics|googletagmanager|doubleclick|facebook\.net)/i.test(u));

  // Build manifest JSON for download-assets.mjs + url->localPath rewrite map for CDN assets
  const assetManifest: Array<{ url: string; dest: string }> = [];
  const rewriteMap = new Map<string, string>();
  for (const u of rawAssetUrls) {
    try {
      const parsed = new URL(u);
      if (parsed.hostname === 'fonts.googleapis.com' || parsed.hostname === 'fonts.gstatic.com') continue;
      // Mirror into public/cdn/<hostname><pathname> for cross-origin CDNs, or public/<pathname> for same-origin
      const cleanPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '').replace(/[<>:"|?*]/g, '_');
      if (!cleanPath) continue;
      const relPublic = parsed.origin === baseOrigin ? `/${cleanPath}` : `/cdn/${parsed.hostname}/${cleanPath}`;
      assetManifest.push({ url: u, dest: path.join('public', relPublic.replace(/^\/+/, '')) });
      rewriteMap.set(u, relPublic);
    } catch { /* ignore */ }
  }

  const manifestJsonPath = path.join(researchDir, 'asset-manifest.json');
  await fs.writeFile(manifestJsonPath, JSON.stringify(assetManifest, null, 2), 'utf-8');
  try {
    await runCommand('node', ['scripts/download-assets.mjs', '--manifest', 'docs/research/asset-manifest.json', '--referer', baseOrigin], outputDir, (l) => emit('info', l));
    scriptsExecuted.push('scripts/download-assets.mjs');
  } catch (e) {
    emit('warn', `[Ogabriel] Some assets skipped during download-assets.mjs: ${e instanceof Error ? e.message.slice(0, 140) : String(e)}`);
  }

  // Rewrite downloaded external CDN URLs to local /cdn/... paths in raw HTML and CSS so the clone is self-contained
  const rawFiles = await fs.readdir(rawHtmlDir);
  for (const f of rawFiles) {
    if (!f.endsWith('.html')) continue;
    const p = path.join(rawHtmlDir, f);
    let html = await fs.readFile(p, 'utf-8');
    for (const [remote, local] of rewriteMap.entries()) {
      if (html.includes(remote)) html = html.split(remote).join(local);
    }
    await fs.writeFile(p, html, 'utf-8');
  }

  // Step 6: Run Ogabriel's committed css-descope.mjs on ALL collected CSS files -> src/app/globals.css
  emit('phase', '[Ogabriel] Running scripts/css-descope.mjs');
  const cssDir = path.join(researchDir, 'css');
  const cssDiskFiles: string[] = [];
  try {
    const cssEntries = (await fs.readdir(cssDir)).filter((f) => f.endsWith('.css')).sort();
    for (const f of cssEntries) {
      const fp = path.join(cssDir, f);
      let cssContent = await fs.readFile(fp, 'utf-8');
      for (const [remote, local] of rewriteMap.entries()) {
        if (cssContent.includes(remote)) cssContent = cssContent.split(remote).join(local);
      }
      await fs.writeFile(fp, cssContent, 'utf-8');
      cssDiskFiles.push(path.relative(outputDir, fp).replace(/\\/g, '/'));
    }
  } catch { /* ignore */ }

  if (cssDiskFiles.length > 0) {
    try {
      await runCommand('node', ['scripts/css-descope.mjs', ...cssDiskFiles, '--out', 'src/app/globals.css'], outputDir, (l) => emit('info', l));
      scriptsExecuted.push('scripts/css-descope.mjs');
    } catch {
      // Fallback: concatenate collected CSS cleanly into src/app/globals.css
      let combined = '';
      for (const rel of cssDiskFiles) {
        combined += `\n/* ${rel} */\n` + await fs.readFile(path.join(outputDir, rel), 'utf-8');
      }
      await fs.writeFile(path.join(outputDir, 'src', 'app', 'globals.css'), combined, 'utf-8');
    }
  }

  // Step 7: Run Ogabriel's committed slice-routes.mjs
  emit('phase', '[Ogabriel] Running scripts/slice-routes.mjs');
  await runCommand('node', ['scripts/slice-routes.mjs'], outputDir, (l) => emit('info', l));
  scriptsExecuted.push('scripts/slice-routes.mjs');

  // Step 8: Run Ogabriel's committed hybrid-postprocess.mjs
  emit('phase', '[Ogabriel] Running scripts/hybrid-postprocess.mjs');
  try {
    await runCommand('node', ['scripts/hybrid-postprocess.mjs'], outputDir, (l) => emit('info', l));
    scriptsExecuted.push('scripts/hybrid-postprocess.mjs');
  } catch (e) {
    emit('warn', `[Ogabriel] hybrid-postprocess.mjs notice: ${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
  }

  // Step 9: Run Ogabriel's committed componentize-routes.mjs
  emit('phase', '[Ogabriel] Running scripts/componentize-routes.mjs');
  let componentized = false;
  try {
    await runCommand('node', ['scripts/componentize-routes.mjs'], outputDir, (l) => emit('info', l));
    scriptsExecuted.push('scripts/componentize-routes.mjs');
    componentized = true;
  } catch (e) {
    emit('warn', `[Ogabriel] componentize-routes.mjs fallback to RouteReplay: ${e instanceof Error ? e.message.slice(0, 140) : String(e)}`);
  }

  // Step 10: Wire Next.js 16 App Router (layout.tsx, RouteReplay.tsx, [[...slug]]/page.tsx)
  emit('phase', '[Ogabriel] Wiring Next.js 16 App Router with Ogabriel RouteReplay runtime');
  const htmlAttrStr = Object.entries(homeHtmlAttrs)
    .filter(([k]) => k.startsWith('data-') || k === 'lang' || k === 'class')
    .map(([k, v]) => (k === 'class' ? `className=${JSON.stringify(v)}` : `${k}=${JSON.stringify(v)}`))
    .join(' ');

  const fontLinkTags = Array.from(googleFontLinks)
    .map((href) => `        <link rel="stylesheet" href=${JSON.stringify(href)} />`)
    .join('\n');

  await fs.writeFile(
    path.join(outputDir, 'src', 'app', 'layout.tsx'),
    `import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: ${JSON.stringify(homeTitle)},
  description: ${JSON.stringify(homeDescription || `Cloned from ${targetUrl} via Ogabriel website-cloner`)},
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html ${htmlAttrStr || 'lang="en"'} suppressHydrationWarning>
      <head>
${fontLinkTags}
      </head>
      <body className=${JSON.stringify(homeBodyClass)} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
`,
    'utf-8'
  );

  await fs.mkdir(path.join(outputDir, 'src', 'components'), { recursive: true });
  await fs.writeFile(
    path.join(outputDir, 'src', 'components', 'RouteReplay.tsx'),
    `'use client';
import { useEffect } from 'react';

export interface ExternalScript {
  src: string;
  type?: string;
  attrs?: Record<string, string>;
}

export function RouteReplay({
  routeSlug,
  externalScripts,
  deferredInline,
}: {
  routeSlug: string;
  externalScripts: ExternalScript[];
  deferredInline: string[];
}) {
  useEffect(() => {
    let cancelled = false;
    const added: HTMLScriptElement[] = [];

    async function replay() {
      for (const sc of externalScripts || []) {
        if (cancelled || !sc.src) continue;
        const el = document.createElement('script');
        el.src = sc.src;
        if (sc.type) el.type = sc.type;
        el.async = false;
        await new Promise<void>((resolve) => {
          el.onload = () => resolve();
          el.onerror = () => resolve();
          document.body.appendChild(el);
          added.push(el);
        });
      }
      for (const code of deferredInline || []) {
        if (cancelled || !code?.trim()) continue;
        const el = document.createElement('script');
        el.textContent = code;
        document.body.appendChild(el);
        added.push(el);
      }
      const wf = (window as unknown as { Webflow?: { ready?: () => void; require?: (m: string) => { init?: () => void } } }).Webflow;
      if (wf) {
        try { wf.ready?.(); } catch {}
        try { wf.require?.('ix2')?.init?.(); } catch {}
      }
    }

    void replay();
    return () => {
      cancelled = true;
      for (const el of added) el.remove();
    };
  }, [routeSlug, externalScripts, deferredInline]);

  return null;
}
`,
    'utf-8'
  );

  await fs.rm(path.join(outputDir, 'src', 'app', 'page.tsx'), { force: true }).catch(() => {});
  const catchAllDir = path.join(outputDir, 'src', 'app', '[[...slug]]');
  await fs.mkdir(catchAllDir, { recursive: true });

  await fs.writeFile(
    path.join(catchAllDir, 'page.tsx'),
    `import fs from 'node:fs/promises';
import path from 'node:path';
import { notFound } from 'next/navigation';
import { RouteReplay, type ExternalScript } from '@/components/RouteReplay';
${componentized ? `import { PAGES } from '@/generated/pages-map';` : ''}

interface SlicedRoute {
  bodyHTML: string;
  externalScripts?: ExternalScript[];
  deferredInline?: string[];
  prePaint?: string;
}

export default async function OgabrielClonedPage({
  params,
}: {
  params: Promise<{ slug?: string[] }>;
}) {
  const { slug: segments } = await params;
  const routeSlug = !segments || segments.length === 0 ? 'index' : segments.join('__');
  const routeJsonPath = path.join(process.cwd(), 'src', 'generated', 'routes', \`\${routeSlug}.json\`);

  let sliced: SlicedRoute;
  try {
    sliced = JSON.parse(await fs.readFile(routeJsonPath, 'utf-8')) as SlicedRoute;
  } catch {
    notFound();
  }

  ${componentized ? `const PageComp = (PAGES as Record<string, React.ComponentType>)[routeSlug];` : `const PageComp = null;`}

  return (
    <>
      {PageComp ? (
        <PageComp />
      ) : (
        <div suppressHydrationWarning dangerouslySetInnerHTML={{ __html: sliced.bodyHTML }} />
      )}
      <RouteReplay
        routeSlug={routeSlug}
        externalScripts={sliced.externalScripts || []}
        deferredInline={sliced.deferredInline || []}
      />
    </>
  );
}
`,
    'utf-8'
  );

  // Strip watermarks & template badges across the entire Ogabriel output
  let watermarkReport: WatermarkCleanReport | undefined;
  if (options.cleanWatermarks !== false) {
    emit('phase', '[Ogabriel] Running Auto-Cleaner to strip watermarks & template badges');
    watermarkReport = await cleanWatermarks(outputDir);
    emit('info', `[Ogabriel] Auto-Cleaner: scanned ${watermarkReport.scannedFiles} files, removed ${watermarkReport.removedDomNodes} badge node(s), neutralized ${watermarkReport.neutralizedScripts} injector script(s), added ${watermarkReport.injectedGuards} CSS guard(s).`);
  }

  // Install & build Next.js 16 project
  let built = false;
  if (!options.skipBuild) {
    emit('phase', '[Ogabriel] Installing Next.js 16 dependencies (npm install)');
    await runCommand('npm', ['install', '--no-audit', '--no-fund'], outputDir, (l) => emit('info', l));
    emit('phase', '[Ogabriel] Building Next.js 16 production bundle (npm run build)');
    await runCommand('npm', ['run', 'build'], outputDir, (l) => emit('info', l));
    built = true;
  }

  emit('info', `[Ogabriel] Completed ${capturedRoutes.length} route(s) via ${scriptsExecuted.length} committed scripts`);
  return {
    engine: 'ogabriel',
    outputDir,
    routes: capturedRoutes,
    scriptsExecuted,
    watermarkReport,
    built,
  };
}

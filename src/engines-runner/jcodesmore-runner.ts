import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { chromium } from 'playwright-extra';
import * as cheerio from 'cheerio';
import type { ProgressHandler, ProgressEvent } from '../types.js';
import { sanitizeFileName } from '../constants.js';
import { cleanWatermarks, type WatermarkCleanReport } from '../watermark-cleaner.js';

export interface JCodesMoreOptions {
  customOutputDir?: string | undefined;
  maxPages?: number | undefined;
  cleanWatermarks?: boolean | undefined;
  skipBuild?: boolean | undefined;
  onProgress?: ProgressHandler | undefined;
}

export interface JCodesMoreResult {
  engine: 'jcodesmore';
  outputDir: string;
  routes: string[];
  assetsDownloaded: number;
  watermarkReport?: WatermarkCleanReport | undefined;
  built: boolean;
}

function runShell(cmd: string, args: string[], cwd: string, onLine?: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === 'win32',
      env: { ...process.env, CI: '1', NEXT_TELEMETRY_DISABLED: '1' },
    });
    let stderrBuf = '';
    child.stdout.on('data', (d: Buffer) => {
      const text = d.toString('utf-8').trim();
      if (text && onLine) onLine(text.split(/\r?\n/).slice(-1)[0] || text);
    });
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString('utf-8');
      stderrBuf += text;
      const trimmed = text.trim();
      if (trimmed && onLine) onLine(trimmed.split(/\r?\n/).slice(-1)[0] || trimmed);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}: ${stderrBuf.slice(-400)}`));
    });
  });
}

function guessExt(urlStr: string, contentType: string): string {
  try {
    const p = new URL(urlStr).pathname;
    const ext = path.extname(p).toLowerCase();
    if (ext && ext.length <= 6) return ext;
  } catch { /* ignore */ }
  const ct = contentType.toLowerCase();
  if (ct.includes('css')) return '.css';
  if (ct.includes('javascript')) return '.js';
  if (ct.includes('woff2')) return '.woff2';
  if (ct.includes('woff')) return '.woff';
  if (ct.includes('ttf') || ct.includes('truetype')) return '.ttf';
  if (ct.includes('otf') || ct.includes('opentype')) return '.otf';
  if (ct.includes('svg')) return '.svg';
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('avif')) return '.avif';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('mp4')) return '.mp4';
  if (ct.includes('webm')) return '.webm';
  return '.bin';
}

function routeToSlug(route: string): string {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (!clean) return 'index';
  return clean.replace(/[^a-zA-Z0-9/_-]+/g, '-').replace(/\//g, '__');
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

export async function runJCodesMoreClone(
  targetUrl: string,
  outputName: string,
  options: JCodesMoreOptions = {}
): Promise<JCodesMoreResult> {
  const emit = (kind: ProgressEvent['kind'], message: string): void => {
    try { options.onProgress?.({ kind, message }); } catch { /* ignore */ }
  };

  const slug = sanitizeFileName(outputName) || 'cloned-site';
  const hubRoot = process.cwd();
  const templateDir = path.join(hubRoot, 'engines', 'jcodesmore');
  const outputDir = options.customOutputDir
    ? path.resolve(options.customOutputDir)
    : path.join(hubRoot, 'output', `jcodesmore-${slug}`);

  emit('phase', `[JCodesMore] Preparing Next.js 16 + Tailwind v4 template in ${outputDir}`);
  await copyTemplate(templateDir, outputDir);

  const researchDir = path.join(outputDir, 'docs', 'research', slug);
  const screenshotsDir = path.join(researchDir, 'screenshots');
  const sitePublicDir = path.join(outputDir, 'public', 'sites', slug);
  const assetsDir = path.join(sitePublicDir, 'assets');
  const componentsDir = path.join(outputDir, 'src', 'components', 'sites', slug);
  const dataDir = path.join(outputDir, 'src', 'data', 'sites', slug);

  await fs.mkdir(screenshotsDir, { recursive: true });
  await fs.mkdir(assetsDir, { recursive: true });
  await fs.mkdir(componentsDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const baseUrlObj = new URL(targetUrl);
  const baseOrigin = baseUrlObj.origin;
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 8, 25));

  const assetMap = new Map<string, string>(); // remoteUrl -> /sites/<slug>/assets/<file>
  const cssFiles = new Map<string, string>(); // localPath -> raw css
  const inFlight = new Set<string>();

  emit('phase', '[JCodesMore] Launching Playwright Chromium for visual observation & extraction');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });

  const capturedRoutes: Array<{
    route: string;
    slug: string;
    title: string;
    description: string;
    htmlAttrs: Record<string, string>;
    bodyClass: string;
    headLinks: Array<{ rel: string; href: string; crossOrigin?: string }>;
    headStyles: string[];
    bodyHtml: string;
    scripts: Array<{ src?: string; inline?: string; type?: string }>;
  }> = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });

    await context.route('**/*', async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
        await route.continue().catch(() => {});
        return;
      }
      const resType = req.resourceType();
      const isAsset = ['image', 'stylesheet', 'font', 'media', 'script'].includes(resType);
      const shouldSave = isAsset && !assetMap.has(reqUrl) && !inFlight.has(reqUrl);
      if (shouldSave) inFlight.add(reqUrl);

      try {
        const resp = await route.fetch();
        const headers = resp.headers();
        const status = resp.status();
        let bodyBuf: Buffer | null = null;

        if (shouldSave && resp.ok() && status !== 204 && status !== 206) {
          const parsed = new URL(reqUrl);
          // Skip analytics/tracking scripts
          const host = parsed.hostname.toLowerCase();
          const isTracker = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|segment\.io|posthog)/.test(host);
          if (!isTracker) {
            bodyBuf = await resp.body();
            const ext = guessExt(reqUrl, headers['content-type'] || '');
            const hash = crypto.createHash('md5').update(reqUrl).digest('hex').slice(0, 8);
            const rawBase = path.basename(parsed.pathname, path.extname(parsed.pathname)) || 'asset';
            const fileName = `${sanitizeFileName(rawBase).slice(0, 40) || 'asset'}-${hash}${ext}`;
            const diskPath = path.join(assetsDir, fileName);
            await fs.writeFile(diskPath, bodyBuf);
            const publicUrl = `/sites/${slug}/assets/${fileName}`;
            assetMap.set(reqUrl, publicUrl);
            if (ext === '.css') {
              cssFiles.set(diskPath, bodyBuf.toString('utf-8'));
            }
          }
        }

        const fulfillBody = bodyBuf ?? await resp.body();
        delete headers['content-encoding'];
        delete headers['content-length'];
        await route.fulfill({ status, headers, body: fulfillBody });
      } catch {
        await route.continue().catch(() => {});
      } finally {
        if (shouldSave) inFlight.delete(reqUrl);
      }
    });

    const queue: string[] = [targetUrl];
    const visited = new Set<string>();
    let designTokens: Record<string, unknown> = {};

    while (queue.length > 0 && visited.size < maxPages) {
      const current = queue.shift()!;
      const normUrl = current.split('#')[0] || current;
      if (visited.has(normUrl)) continue;
      visited.add(normUrl);

      const urlObj = new URL(normUrl);
      const routePath = urlObj.pathname === '' ? '/' : urlObj.pathname;
      const pageSlug = routeToSlug(routePath);

      emit('page', `[JCodesMore] Observing & capturing ${routePath}`);
      const page = await context.newPage();
      try {
        const nav = await page.goto(normUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (nav && !nav.ok()) {
          await page.close();
          continue;
        }
        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
        await page.evaluate(async () => { if (document.fonts) await document.fonts.ready; }).catch(() => {});

        // Scroll through page to trigger lazy images & scroll animations
        await page.evaluate(async () => {
          const step = Math.max(300, Math.floor(window.innerHeight / 2));
          const maxH = () => Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0);
          let y = 0;
          const t0 = Date.now();
          while (y <= maxH() && y < 40000 && Date.now() - t0 < 4000) {
            window.scrollTo(0, y);
            window.dispatchEvent(new Event('scroll'));
            await new Promise((r) => setTimeout(r, 70));
            y += step;
          }
          window.scrollTo(0, 0);
          await new Promise((r) => setTimeout(r, 250));
        }).catch(() => {});

        await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});

        // Save desktop & mobile screenshots for homepage (JCodesMore research protocol)
        if (visited.size === 1) {
          await page.screenshot({ path: path.join(screenshotsDir, 'desktop-home.png'), fullPage: false }).catch(() => {});
          designTokens = await page.evaluate(() => {
            const bodyCs = getComputedStyle(document.body);
            const h1 = document.querySelector('h1');
            const h1Cs = h1 ? getComputedStyle(h1) : null;
            return {
              title: document.title,
              url: location.href,
              bodyFont: bodyCs.fontFamily,
              bodyBg: bodyCs.backgroundColor,
              bodyColor: bodyCs.color,
              h1Font: h1Cs?.fontFamily || null,
              h1Size: h1Cs?.fontSize || null,
              fontsLoaded: document.fonts ? Array.from(document.fonts).map((f) => `${f.family} (${f.weight})`).slice(0, 30) : [],
            };
          });
          await page.setViewportSize({ width: 390, height: 844 });
          await new Promise((r) => setTimeout(r, 300));
          await page.screenshot({ path: path.join(screenshotsDir, 'mobile-home.png'), fullPage: false }).catch(() => {});
          await page.setViewportSize({ width: 1440, height: 900 });
          await new Promise((r) => setTimeout(r, 200));
        }

        const rawHtml = await page.content();
        const $ = cheerio.load(rawHtml);

        // Discover same-origin links
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href');
          if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return;
          try {
            const u = new URL(href, normUrl);
            if (u.origin === baseOrigin && !/\.(pdf|png|jpg|jpeg|webp|svg|zip|mp4)$/i.test(u.pathname)) {
              const clean = `${u.origin}${u.pathname}`;
              if (!visited.has(clean) && !queue.includes(clean)) queue.push(clean);
            }
          } catch { /* ignore */ }
        });

        // Capture html attributes (crucial for Webflow data-wf-site / data-wf-page!)
        const htmlAttrs: Record<string, string> = {};
        const htmlEl = $('html')[0];
        if (htmlEl && 'attribs' in htmlEl) {
          for (const [k, v] of Object.entries(htmlEl.attribs)) {
            htmlAttrs[k] = v;
          }
        }
        const bodyClass = $('body').attr('class') || '';
        const title = $('title').text().trim() || slug;
        const description = $('meta[name="description"]').attr('content') || '';

        const headLinks: Array<{ rel: string; href: string; crossOrigin?: string }> = [];
        $('head link[rel="stylesheet"], head link[rel="preconnect"], head link[rel="icon"], head link[rel="shortcut icon"]').each((_, el) => {
          const rel = $(el).attr('rel') || '';
          const href = $(el).attr('href');
          if (!href) return;
          try {
            const abs = new URL(href, normUrl).href;
            const local = assetMap.get(abs);
            const entry: { rel: string; href: string; crossOrigin?: string } = {
              rel,
              href: local || abs,
            };
            const co = $(el).attr('crossorigin');
            if (co !== undefined) entry.crossOrigin = co;
            headLinks.push(entry);
          } catch { /* ignore */ }
        });

        const headStyles: string[] = [];
        $('head style').each((_, el) => {
          const css = $(el).html();
          if (css && css.trim()) headStyles.push(css);
        });

        // Extract executable scripts from body/head (excluding analytics & JSON islands)
        const scripts: Array<{ src?: string; inline?: string; type?: string }> = [];
        $('script').each((_, el) => {
          const type = ($(el).attr('type') || '').toLowerCase();
          if (type === 'application/json' || type === 'application/ld+json') return; // keep JSON islands in body
          const src = $(el).attr('src');
          if (src) {
            try {
              const abs = new URL(src, normUrl).href;
              if (/(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|posthog)/i.test(abs)) {
                $(el).remove();
                return;
              }
              const local = assetMap.get(abs);
              const sc: { src?: string; type?: string } = { src: local || abs };
              if (type) sc.type = type;
              scripts.push(sc);
            } catch { /* ignore */ }
            $(el).remove();
          } else {
            const inline = $(el).html() || '';
            if (inline.trim() && !/gtag|fbq|posthog|googletagmanager/i.test(inline)) {
              const sc: { inline?: string; type?: string } = { inline };
              if (type) sc.type = type;
              scripts.push(sc);
            }
            $(el).remove();
          }
        });

        // Rewrite asset URLs inside body
        $('[src], [poster], [data-src]').each((_, el) => {
          for (const attr of ['src', 'poster', 'data-src']) {
            const val = $(el).attr(attr);
            if (!val || val.startsWith('data:') || val.startsWith('blob:')) continue;
            try {
              const abs = new URL(val, normUrl).href;
              const local = assetMap.get(abs);
              if (local) $(el).attr(attr, local);
            } catch { /* ignore */ }
          }
        });

        $('[srcset]').each((_, el) => {
          const val = $(el).attr('srcset');
          if (!val) return;
          const rewritten = val
            .split(',')
            .map((part) => {
              const tokens = part.trim().split(/\s+/);
              if (!tokens[0]) return part;
              try {
                const abs = new URL(tokens[0], normUrl).href;
                const local = assetMap.get(abs);
                if (local) tokens[0] = local;
              } catch { /* ignore */ }
              return tokens.join(' ');
            })
            .join(', ');
          $(el).attr('srcset', rewritten);
        });

        // Rewrite internal <a href> to root-relative paths for Next.js routing
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href');
          if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
          try {
            const u = new URL(href, normUrl);
            if (u.origin === baseOrigin) {
              $(el).attr('href', `${u.pathname || '/'}${u.search}${u.hash}`);
            }
          } catch { /* ignore */ }
        });

        // Rewrite inline style background-image urls
        $('[style]').each((_, el) => {
          let st = $(el).attr('style') || '';
          if (st.includes('url(')) {
            st = st.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, q, raw) => {
              if (raw.startsWith('data:') || raw.startsWith('blob:')) return full;
              try {
                const abs = new URL(raw, normUrl).href;
                const local = assetMap.get(abs);
                return local ? `url(${q}${local}${q})` : full;
              } catch {
                return full;
              }
            });
            $(el).attr('style', st);
          }
        });

        capturedRoutes.push({
          route: routePath,
          slug: pageSlug,
          title,
          description,
          htmlAttrs,
          bodyClass,
          headLinks,
          headStyles,
          bodyHtml: $('body').html() || '',
          scripts,
        });
      } finally {
        await page.close();
      }
    }

    // Save research artifacts (JCodesMore protocol)
    await fs.writeFile(
      path.join(researchDir, 'design-tokens.json'),
      JSON.stringify({ sourceUrl: targetUrl, routes: capturedRoutes.map((r) => r.route), designTokens, assetsCount: assetMap.size }, null, 2),
      'utf-8'
    );
  } finally {
    await browser.close();
  }

  // Download & rewrite url(...) references inside localized CSS files
  emit('phase', `[JCodesMore] Localizing ${cssFiles.size} stylesheet(s) and ${assetMap.size} asset(s)`);
  for (const [diskPath, rawCss] of cssFiles.entries()) {
    const rewrittenCss = rawCss.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, q, raw) => {
      if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('#')) return full;
      for (const [remoteUrl, localPath] of assetMap.entries()) {
        if (remoteUrl.endsWith(raw) || remoteUrl === raw) {
          return `url(${q}${localPath}${q})`;
        }
      }
      return full;
    });
    await fs.writeFile(diskPath, rewrittenCss, 'utf-8');
  }

  // Write route data JSON files + modular Next.js 16 React 19 components
  emit('phase', `[JCodesMore] Generating Next.js 16 App Router components for ${capturedRoutes.length} route(s)`);
  for (const r of capturedRoutes) {
    await fs.writeFile(path.join(dataDir, `${r.slug}.json`), JSON.stringify(r, null, 2), 'utf-8');
  }

  const home = capturedRoutes[0];
  if (!home) {
    throw new Error(`JCodesMore runner failed to capture any route from ${targetUrl}`);
  }

  // Write SiteRuntime.tsx (replays original scripts in exact order on mount & route change)
  await fs.writeFile(
    path.join(componentsDir, 'SiteRuntime.tsx'),
    `'use client';
import { useEffect } from 'react';

export interface ScriptSpec {
  src?: string;
  inline?: string;
  type?: string;
}

export function SiteRuntime({ scripts, routeKey }: { scripts: ScriptSpec[]; routeKey: string }) {
  useEffect(() => {
    let cancelled = false;
    const added: HTMLScriptElement[] = [];

    async function runScripts() {
      for (const spec of scripts) {
        if (cancelled) return;
        const el = document.createElement('script');
        if (spec.type) el.type = spec.type;
        if (spec.src) {
          el.src = spec.src;
          el.async = false;
          await new Promise<void>((resolve) => {
            el.onload = () => resolve();
            el.onerror = () => resolve();
            document.body.appendChild(el);
            added.push(el);
          });
        } else if (spec.inline) {
          el.textContent = spec.inline;
          document.body.appendChild(el);
          added.push(el);
        }
      }
      // Re-initialize Webflow IX2 if present
      const wf = (window as unknown as { Webflow?: { ready?: () => void; require?: (m: string) => { init?: () => void } } }).Webflow;
      if (wf) {
        try { wf.ready?.(); } catch {}
        try { wf.require?.('ix2')?.init?.(); } catch {}
      }
    }

    void runScripts();
    return () => {
      cancelled = true;
      for (const el of added) {
        el.remove();
      }
    };
  }, [routeKey, scripts]);

  return null;
}
`,
    'utf-8'
  );

  // Write SitePageView.tsx
  await fs.writeFile(
    path.join(componentsDir, 'SitePageView.tsx'),
    `'use client';
import { SiteRuntime, type ScriptSpec } from './SiteRuntime';

export interface RoutePayload {
  route: string;
  slug: string;
  title: string;
  description: string;
  bodyClass: string;
  headStyles: string[];
  bodyHtml: string;
  scripts: ScriptSpec[];
}

export function SitePageView({ data }: { data: RoutePayload }) {
  return (
    <>
      {data.headStyles.map((css, i) => (
        <style key={i} dangerouslySetInnerHTML={{ __html: css }} />
      ))}
      <div
        style={{ display: 'contents' }}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: data.bodyHtml }}
      />
      <SiteRuntime scripts={data.scripts} routeKey={data.route} />
    </>
  );
}
`,
    'utf-8'
  );

  // Write src/app/layout.tsx preserving original HTML attributes & stylesheets
  const wfAttrsEntries = Object.entries(home.htmlAttrs)
    .filter(([k]) => k.startsWith('data-') || k === 'lang' || k === 'class')
    .map(([k, v]) => (k === 'class' ? `className=${JSON.stringify(v)}` : `${k}=${JSON.stringify(v)}`))
    .join(' ');

  const linkTags = home.headLinks
    .map((l) => {
      const co = l.crossOrigin !== undefined ? ` crossOrigin=${JSON.stringify(l.crossOrigin || 'anonymous')}` : '';
      return `        <link rel=${JSON.stringify(l.rel)} href=${JSON.stringify(l.href)}${co} />`;
    })
    .join('\n');

  await fs.writeFile(
    path.join(outputDir, 'src', 'app', 'layout.tsx'),
    `import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: ${JSON.stringify(home.title)},
  description: ${JSON.stringify(home.description || `Cloned from ${targetUrl} via JCodesMore engine`)},
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html ${wfAttrsEntries || 'lang="en"'} suppressHydrationWarning>
      <head>
${linkTags}
      </head>
      <body className=${JSON.stringify(home.bodyClass)} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
`,
    'utf-8'
  );

  // Clean globals.css so Tailwind reset doesn't conflict with cloned site's own stylesheets
  await fs.writeFile(
    path.join(outputDir, 'src', 'app', 'globals.css'),
    `/* JCodesMore Clone Global Styles — Target stylesheets loaded via layout.tsx */\n`,
    'utf-8'
  );

  // Remove starter src/app/page.tsx if present and use catch-all [[...slug]]/page.tsx
  await fs.rm(path.join(outputDir, 'src', 'app', 'page.tsx'), { force: true }).catch(() => {});
  const catchAllDir = path.join(outputDir, 'src', 'app', '[[...slug]]');
  await fs.mkdir(catchAllDir, { recursive: true });

  const routeMapObj: Record<string, string> = {};
  for (const r of capturedRoutes) {
    routeMapObj[r.route] = r.slug;
    if (r.route.endsWith('/') && r.route.length > 1) {
      routeMapObj[r.route.slice(0, -1)] = r.slug;
    }
  }

  await fs.writeFile(
    path.join(catchAllDir, 'page.tsx'),
    `import fs from 'node:fs/promises';
import path from 'node:path';
import { notFound } from 'next/navigation';
import { SitePageView, type RoutePayload } from '@/components/sites/${slug}/SitePageView';

const ROUTE_TO_SLUG: Record<string, string> = ${JSON.stringify(routeMapObj, null, 2)};

export async function generateStaticParams() {
  return Object.keys(ROUTE_TO_SLUG).map((route) => ({
    slug: route === '/' ? [] : route.replace(/^\\/+|\\/+$/g, '').split('/'),
  }));
}

export default async function ClonedRoutePage({
  params,
}: {
  params: Promise<{ slug?: string[] }>;
}) {
  const { slug: segments } = await params;
  const route = !segments || segments.length === 0 ? '/' : '/' + segments.join('/');
  const fileSlug = ROUTE_TO_SLUG[route] || ROUTE_TO_SLUG[route.replace(/\\/+$/, '')] || (route === '/' ? 'index' : null);
  if (!fileSlug) notFound();

  const jsonPath = path.join(process.cwd(), 'src', 'data', 'sites', '${slug}', \`\${fileSlug}.json\`);
  const raw = await fs.readFile(jsonPath, 'utf-8');
  const data = JSON.parse(raw) as RoutePayload;
  return <SitePageView data={data} />;
}
`,
    'utf-8'
  );

  // Strip watermarks & template badges
  let watermarkReport: WatermarkCleanReport | undefined;
  if (options.cleanWatermarks !== false) {
    emit('phase', '[JCodesMore] Running Auto-Cleaner to strip watermarks & template badges');
    // Also clean bodyHtml inside route JSON files directly
    for (const r of capturedRoutes) {
      const jsonPath = path.join(dataDir, `${r.slug}.json`);
      const $ = cheerio.load(r.bodyHtml, null, false);
      $('.w-webflow-badge, #__framer-badge-container, [id*="__framer-badge"], a[href*="utm_campaign=brandjs"], a[href*="webflow.com/templates"]').remove();
      $('a, button').each((_, el) => {
        const txt = $(el).text().replace(/\s+/g, ' ').trim();
        if (/^(copy this site|made in webflow|made in framer|buy now|more templates|get template|buy template)/i.test(txt)) {
          $(el).remove();
        }
      });
      r.bodyHtml = $.html();
      await fs.writeFile(jsonPath, JSON.stringify(r, null, 2), 'utf-8');
    }
    watermarkReport = await cleanWatermarks(outputDir);
    emit('info', `[JCodesMore] Auto-Cleaner: scanned ${watermarkReport.scannedFiles} files, neutralized ${watermarkReport.neutralizedScripts} script(s), added ${watermarkReport.injectedGuards} CSS guard(s).`);
  }

  // Install & build Next.js 16 project
  let built = false;
  if (!options.skipBuild) {
    emit('phase', '[JCodesMore] Installing Next.js 16 dependencies (npm install)');
    await runShell('npm', ['install', '--no-audit', '--no-fund'], outputDir, (line) => emit('info', line));
    emit('phase', '[JCodesMore] Building Next.js 16 production bundle (npm run build)');
    await runShell('npm', ['run', 'build'], outputDir, (line) => emit('info', line));
    built = true;
  }

  emit('info', `[JCodesMore] Completed ${capturedRoutes.length} route(s), ${assetMap.size} localized asset(s)`);
  return {
    engine: 'jcodesmore',
    outputDir,
    routes: capturedRoutes.map((r) => r.route),
    assetsDownloaded: assetMap.size,
    watermarkReport,
    built,
  };
}

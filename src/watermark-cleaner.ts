import fs from 'fs/promises';
import path from 'path';
import * as cheerio from 'cheerio';

export interface WatermarkCleanReport {
  scannedFiles: number;
  modifiedFiles: number;
  removedDomNodes: number;
  neutralizedScripts: number;
  injectedGuards: number;
  details: string[];
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  '.uncage-archive',
  'dist',
  'build',
  '.turbo',
]);

const BADGE_SELECTORS = [
  '.w-webflow-badge',
  'a.w-webflow-badge',
  '#__framer-badge-container',
  '[id*="__framer-badge"]',
  '[class*="framer-badge"]',
  '[data-framer-badge]',
  '[data-testid="wix-ads"]',
  '#WIX_ADS',
  '.sqs-announcement-bar-dropzone[data-promo="squarespace"]',
];

const PROMO_TEXT_PATTERNS = [
  /^\s*made\s+in\s+framer\s*$/i,
  /^\s*made\s+in\s+webflow\s*$/i,
  /^\s*built\s+with\s+(framer|webflow|wix|squarespace)\s*$/i,
  /^\s*powered\s+by\s+(framer|webflow|wix|squarespace)\s*$/i,
  /^\s*buy\s+now\s*(\(\s*\$\d+[\d.,]*\s*\))?\s*$/i,
  /^\s*buy\s+template\s*(\(\s*\$\d+[\d.,]*\s*\))?\s*$/i,
  /^\s*get\s+template\s*(\(\s*\$\d+[\d.,]*\s*\))?\s*$/i,
  /^\s*more\s+templates\s*$/i,
  /^\s*remix\s*(in\s+framer|template|for\s+free)?\s*$/i,
  /^\s*use\s+for\s+free\s*$/i,
  /^\s*clone\s+(this\s+)?(site|template)\s*$/i,
  /^\s*copy\s+this\s+site\s*$/i,
];

const PROMO_HREF_PATTERNS = [
  /webflow\.com\/?\?utm_campaign=brandjs/i,
  /framer\.com\/?\?utm_/i,
  /framer\.com\/marketplace/i,
  /framer\.link\//i,
  /webflow\.com\/templates/i,
  /lemonsqueezy\.com/i,
  /gumroad\.com/i,
  /buy\.stripe\.com/i,
];

const DEFENSIVE_WATERMARK_CSS = `
/* ZE-Uncage Hub Auto-Cleaner: Defensive Watermark & Template Badge Guard */
.w-webflow-badge,
a.w-webflow-badge,
#__framer-badge-container,
[id*="__framer-badge"],
[class*="framer-badge"],
[data-framer-badge],
#WIX_ADS,
[data-testid="wix-ads"] {
  display: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
  width: 0 !important;
  height: 0 !important;
  overflow: hidden !important;
}
`.trim();

function matchesPromoText(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 60) return false;
  return PROMO_TEXT_PATTERNS.some((re) => re.test(normalized));
}

function matchesPromoHref(href: string): boolean {
  if (!href) return false;
  return PROMO_HREF_PATTERNS.some((re) => re.test(href));
}

async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function cleanHtmlString(html: string, relPath: string, report: WatermarkCleanReport): { html: string; changed: boolean } {
  const $ = cheerio.load(html);
  let changed = false;

  // 1. Direct badge selectors
  for (const selector of BADGE_SELECTORS) {
    const matched = $(selector);
    if (matched.length > 0) {
      report.removedDomNodes += matched.length;
      report.details.push(`${relPath}: removed ${matched.length} node(s) matching ${selector}`);
      matched.remove();
      changed = true;
    }
  }

  // 2. Promo links & floating template badges (Buy now ($39), More Templates, Made in Framer/Webflow, Remix)
  $('a, button').each((_, el) => {
    const $el = $(el);
    const text = $el.text().replace(/\s+/g, ' ').trim();
    const href = $el.attr('href') || '';
    const isPromo = matchesPromoText(text) || (matchesPromoHref(href) && text.length <= 60);
    if (isPromo) {
      report.removedDomNodes += 1;
      report.details.push(`${relPath}: removed promo element "${text || href}"`);
      const $parent = $el.parent();
      $el.remove();
      // If parent was a dedicated floating wrapper that is now empty, remove it too
      if (
        $parent.length > 0 &&
        $parent.children().length === 0 &&
        $parent.text().trim() === '' &&
        !['BODY', 'HTML', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'SECTION'].includes(($parent[0]?.tagName || '').toUpperCase())
      ) {
        $parent.remove();
      }
      changed = true;
    }
  });

  // 3. Remove inline scripts solely responsible for injecting Framer/Webflow badges
  $('script:not([src])').each((_, el) => {
    const code = $(el).html() || '';
    if (
      (/__framer-badge-container/i.test(code) && code.length < 4000) ||
      (/w-webflow-badge/i.test(code) && /appendChild|insertAdjacentHTML|createElement/i.test(code) && code.length < 4000)
    ) {
      $(el).remove();
      report.neutralizedScripts += 1;
      report.details.push(`${relPath}: removed inline badge-injector <script>`);
      changed = true;
    }
  });

  // 4. Inject defensive CSS guard in <head> (idempotent)
  if ($('head').length > 0 && $('style[data-ze-watermark-guard]').length === 0) {
    $('head').append(`\n<style data-ze-watermark-guard="true">${DEFENSIVE_WATERMARK_CSS}</style>\n`);
    report.injectedGuards += 1;
    changed = true;
  }

  return { html: changed ? $.html() : html, changed };
}

function cleanJsString(code: string, relPath: string, report: WatermarkCleanReport): { code: string; changed: boolean } {
  let updated = code;
  let changed = false;

  // Webflow runtime brandjs badge injector neutralization (keeps IX2 animations intact)
  if (updated.includes('w-webflow-badge')) {
    // Neutralize Webflow's brand module badge attachment safely without breaking syntax
    const next = updated
      .replace(/\.append\(\s*\$badge\s*\)/g, '/* ze-cleaned-badge */')
      .replace(/w-webflow-badge/g, 'ze-removed-badge-noop');
    if (next !== updated) {
      updated = next;
      changed = true;
      report.neutralizedScripts += 1;
      report.details.push(`${relPath}: neutralized Webflow brandjs badge injector`);
    }
  }

  // Framer badge injector neutralization
  if (updated.includes('__framer-badge-container')) {
    const next = updated.replace(/__framer-badge-container/g, '__ze_removed_badge_noop');
    if (next !== updated) {
      updated = next;
      changed = true;
      report.neutralizedScripts += 1;
      report.details.push(`${relPath}: neutralized Framer badge injector`);
    }
  }

  return { code: updated, changed };
}

function cleanJsxString(code: string, relPath: string, report: WatermarkCleanReport): { code: string; changed: boolean } {
  let updated = code;
  let changed = false;

  // Strip self-contained anchor/div badge JSX blocks for Webflow/Framer watermarks
  const jsxBadgeRegexes = [
    /<a\b[^>]*className=["'][^"']*w-webflow-badge[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,
    /<div\b[^>]*id=["']__framer-badge-container["'][^>]*>[\s\S]*?<\/div>/gi,
    /<a\b[^>]*href=["'][^"']*(?:webflow\.com\/\?utm_campaign=brandjs|framer\.com\/\?utm_)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,
  ];

  for (const re of jsxBadgeRegexes) {
    const next = updated.replace(re, '');
    if (next !== updated) {
      updated = next;
      changed = true;
      report.removedDomNodes += 1;
      report.details.push(`${relPath}: stripped watermark JSX block`);
    }
  }

  return { code: updated, changed };
}

function cleanCssString(css: string, relPath: string, report: WatermarkCleanReport): { css: string; changed: boolean } {
  if (css.includes('data-ze-watermark-guard') || css.includes('ZE-Uncage Hub Auto-Cleaner')) {
    return { css, changed: false };
  }
  // Only append defensive guard to global CSS entry files (globals.css / index.css / main.css)
  const base = path.basename(relPath).toLowerCase();
  if (base === 'globals.css' || base === 'global.css' || base === 'index.css') {
    report.injectedGuards += 1;
    report.details.push(`${relPath}: appended defensive watermark guard CSS`);
    return { css: `${css}\n\n${DEFENSIVE_WATERMARK_CSS}\n`, changed: true };
  }
  return { css, changed: false };
}

export async function cleanWatermarks(targetDir: string): Promise<WatermarkCleanReport> {
  const report: WatermarkCleanReport = {
    scannedFiles: 0,
    modifiedFiles: 0,
    removedDomNodes: 0,
    neutralizedScripts: 0,
    injectedGuards: 0,
    details: [],
  };

  const files = await walkFiles(targetDir);
  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    if (!['.html', '.htm', '.js', '.mjs', '.cjs', '.tsx', '.jsx', '.css'].includes(ext)) {
      continue;
    }

    report.scannedFiles += 1;
    const relPath = path.relative(targetDir, filePath).replace(/\\/g, '/');

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      if (ext === '.html' || ext === '.htm') {
        const res = cleanHtmlString(content, relPath, report);
        if (res.changed) {
          await fs.writeFile(filePath, res.html, 'utf-8');
          report.modifiedFiles += 1;
        }
      } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        const res = cleanJsString(content, relPath, report);
        if (res.changed) {
          await fs.writeFile(filePath, res.code, 'utf-8');
          report.modifiedFiles += 1;
        }
      } else if (ext === '.tsx' || ext === '.jsx') {
        const res = cleanJsxString(content, relPath, report);
        if (res.changed) {
          await fs.writeFile(filePath, res.code, 'utf-8');
          report.modifiedFiles += 1;
        }
      } else if (ext === '.css') {
        const res = cleanCssString(content, relPath, report);
        if (res.changed) {
          await fs.writeFile(filePath, res.css, 'utf-8');
          report.modifiedFiles += 1;
        }
      }
    } catch {
      /* ignore unreadable/binary edge files */
    }
  }

  return report;
}

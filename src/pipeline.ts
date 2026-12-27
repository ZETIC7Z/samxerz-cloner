import path from 'path';
import { extract } from './extractor.js';
import { optimizeExtractedCss } from './optimizer.js';
import { resolveFormat } from './formats/index.js';
import { readGeneratedFiles, reconcileGeneratedFiles } from './output-cleanup.js';
import { sanitizeFileName } from './constants.js';
import { writeExportReport } from './export-report.js';
import { loadUncagePlugins, runAssembleHooks, runHTMLRewriteHooks } from './plugins.js';
import { cleanWatermarks, type WatermarkCleanReport } from './watermark-cleaner.js';
import type { ExportFormat, ExtractorOptions, ProgressHandler, ProgressEvent } from './types.js';

export interface CloneResult {
  pages: Record<string, string>;
  outputDir: string;
  originalHead: string;
  runtimeScripts: string[];
  format: ExportFormat;
  watermarkReport?: WatermarkCleanReport | undefined;
}

export async function cloneSite(
  url: string,
  outputName: string,
  options: ExtractorOptions & { purge?: boolean; keepAnalytics?: boolean; format?: ExportFormat } = {},
  onProgress?: ProgressHandler
): Promise<CloneResult> {
  const emit = (kind: ProgressEvent['kind'], message: string): void => {
    try { onProgress?.({ kind, message }); } catch { /* listener must never break the run */ }
  };

  const strategy = resolveFormat(options.format || 'html');
  const plugins = options.plugins ?? await loadUncagePlugins();
  if (plugins.length > 0) {
    const message = `Loaded ${plugins.length} plugin(s) from uncage.config.ts`;
    console.log(`  [Plugins] ${message}`);
    emit('info', message);
  }

  const extractorOptions: ExtractorOptions = { ...options, plugins };
  if (onProgress) extractorOptions.onProgress = onProgress;

  const targetDir = options.customOutputDir
    ? path.resolve(options.customOutputDir)
    : outputPathFor(outputName);
  const previous = await readGeneratedFiles(targetDir);

  // Step 1: Extract (stealth crawler, asset harvest, hydrated DOM capture)
  emit('phase', `Starting extraction (${strategy.name})`);
  const { pages, outputDir, originalHead, runtimeScripts } = await extract(url, outputName, extractorOptions);

  for (const [route, html] of Object.entries(pages)) {
    const pageUrl = new URL(route === '/index' ? '/' : route, url).href;
    pages[route] = await runHTMLRewriteHooks(plugins, { url: pageUrl, route, html }, (message) => emit('warn', message));
  }

  // Step 1.5: Minify CSS; remove selectors only when explicitly requested.
  emit('phase', options.purge === true ? 'Purging and minifying CSS' : 'Minifying CSS');
  await optimizeExtractedCss(outputDir, pages, options.purge === true);

  // Step 2: Compile pages using selected strategy (Static HTML or React TSX/JSX)
  emit('phase', `Compiling ${strategy.name}`);
  await strategy.compile(outputDir, pages, runtimeScripts, {
    keepAnalytics: options.keepAnalytics,
    onProgress,
  });

  // Step 3: Assemble project structure
  emit('phase', `Assembling ${strategy.name} project`);
  await strategy.assemble(outputDir, url, originalHead, Object.keys(pages), runtimeScripts, {
    keepAnalytics: options.keepAnalytics,
    onProgress,
  });
  await runAssembleHooks(plugins, { outputDir, sourceUrl: url, routes: Object.keys(pages) }, (message) => emit('warn', message));

  // Step 4: Auto-Clean Watermarks & Template Badges (enabled by default)
  let watermarkReport: WatermarkCleanReport | undefined;
  if (options.cleanWatermarks !== false) {
    emit('phase', 'Stripping watermarks & template badges');
    watermarkReport = await cleanWatermarks(outputDir);
    const wmMsg = `Auto-Cleaner: scanned ${watermarkReport.scannedFiles} files, removed ${watermarkReport.removedDomNodes} badge node(s), neutralized ${watermarkReport.neutralizedScripts} injector script(s), added ${watermarkReport.injectedGuards} CSS guard(s).`;
    console.log(`  [Watermark Cleaner] ${wmMsg}`);
    emit('info', wmMsg);
  }

  if (strategy.format === 'html') {
    await reconcileGeneratedFiles(outputDir, previous, Object.keys(pages));
  }

  try {
    const report = await writeExportReport(outputDir, url, Object.keys(pages));
    const { pages: pageCount, mappedAssets, missingPages, missingAssets, brokenLocalReferences, externalResources } = report.summary;
    const issues = missingPages + missingAssets + brokenLocalReferences;
    const message = `Export quality: ${pageCount} page(s), ${mappedAssets} mapped asset(s), ${issues} missing local file/reference(s), ${externalResources} external resource(s). See export-report.json.`;
    console.log(`  [Report] ${message}`);
    emit(issues > 0 ? 'warn' : 'info', message);
  } catch (error) {
    const message = `Could not write export quality report: ${error instanceof Error ? error.message : String(error)}`;
    console.log(`  ⚠️ ${message}`);
    emit('warn', message);
  }

  emit('info', `Exported ${Object.keys(pages).length} page(s) in ${strategy.name} format`);
  return { pages, outputDir, originalHead, runtimeScripts, format: strategy.format, watermarkReport };
}

// Backward-compatible alias for Static HTML cloning
export async function cloneToStaticHtml(
  url: string,
  outputName: string,
  options: ExtractorOptions & { purge?: boolean; keepAnalytics?: boolean } = {},
  onProgress?: ProgressHandler
): Promise<CloneResult> {
  return cloneSite(url, outputName, { ...options, format: options.format || 'html' }, onProgress);
}

export function outputPathFor(outputName: string): string {
  return path.join(process.cwd(), 'output', sanitizeFileName(outputName) || 'extracted-site');
}

import type { ExportFormat, ExporterStrategy } from '../types.js';
import { FORMAT_ALIASES } from '../types.js';
import { reactTsStrategy } from './react-ts.js';
import { reactJsStrategy } from './react-js.js';
import { htmlStrategy } from './html.js';

export const strategies: Record<ExportFormat, ExporterStrategy> = {
  'react-ts': reactTsStrategy,
  'react-js': reactJsStrategy,
  'html': htmlStrategy,
};

// Full format resolution supporting Static HTML, React+TypeScript, and React+JS.
export function resolveFormat(input?: string): ExporterStrategy {
  if (input) {
    const normalized = input.trim().toLowerCase();
    const resolvedFormat = FORMAT_ALIASES[normalized];
    if (resolvedFormat && strategies[resolvedFormat]) {
      return strategies[resolvedFormat];
    }
    console.warn(`  ⚠️ Unknown format "${input}", defaulting to Static HTML.`);
  }
  return htmlStrategy;
}

// Kept for API compatibility; the CLI no longer calls this (React is paused,
// so there is no format to pick).
export async function promptFormat(): Promise<ExporterStrategy> {
  return htmlStrategy;
}

export { reactTsStrategy, reactJsStrategy, htmlStrategy };

import http from 'http';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { ZipArchive } from 'archiver';
import type { ProgressEvent, ExtractorOptions, ExportFormat } from './types.js';
import { cloneSite } from './pipeline.js';
import { runJCodesMoreClone } from './engines-runner/jcodesmore-runner.js';
import { runOgabrielClone } from './engines-runner/ogabriel-runner.js';
import { sanitizeFileName } from './constants.js';
import { isPathInside } from './path-utils.js';

export type ClonerEngine = 'ze-uncage' | 'jcodesmore' | 'ogabriel';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');
const UI_FILE = path.join(UI_DIR, 'index.html');
const REACT_STATUS_FILE = path.join(UI_DIR, 'react-cloner-status.html');
const TOS_FILE = path.join(UI_DIR, 'tos.html');
const CHANGELOG_FILE = path.join(UI_DIR, 'changelog.html');
const BG_VIDEO_FILE = path.join(UI_DIR, 'bg.mp4');

export interface WebUIOptions {
  port?: number;
  hostname?: string;
}

let nextPreviewPort = 7000;

const PREVIEW_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

function startPreviewServer(dir: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        let pathname = decodeURIComponent(reqUrl.pathname);
        if (pathname.endsWith('/')) pathname += 'index.html';

        const resolvedDir = await fs.realpath(dir);
        let filepath = path.resolve(resolvedDir, `.${pathname}`);
        if (!isPathInside(resolvedDir, filepath)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }

        let stat: any;
        try {
          stat = await fs.stat(filepath);
          if (stat.isDirectory()) {
            filepath = path.join(filepath, 'index.html');
            stat = await fs.stat(filepath);
          }
        } catch {
          try {
            const htmlPath = filepath + '.html';
            stat = await fs.stat(htmlPath);
            filepath = htmlPath;
          } catch {
            try {
              const fileDir = path.dirname(filepath);
              const realFileDir = await fs.realpath(fileDir);
              if (!isPathInside(resolvedDir, realFileDir)) throw new Error('Forbidden');
              const { name } = path.parse(filepath);
              const entries = await fs.readdir(realFileDir);
              const fuzzyMatch = entries.find(
                (f) => f.startsWith(name + '-') || f.startsWith(name + '.')
              );
              if (fuzzyMatch) {
                const candidate = path.join(realFileDir, fuzzyMatch);
                stat = await fs.stat(candidate);
                filepath = candidate;
              } else {
                throw new Error('Not found');
              }
            } catch {
              res.writeHead(404, { 'Content-Type': 'text/plain' });
              return res.end('Not found');
            }
          }
        }

        const realFilePath = await fs.realpath(filepath);
        if (!isPathInside(resolvedDir, realFilePath)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (!stat.isFile()) {
          res.writeHead(404);
          return res.end('Not found');
        }
        const ext = path.extname(filepath).toLowerCase();
        const contentType = PREVIEW_MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': stat.size,
        });
        createReadStream(realFilePath).pipe(res);
      } catch {
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    });

    function tryListen(port: number) {
      if (port > 7099) return reject(new Error('No available ports in 7000-7099 range'));
      srv.once('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          tryListen(port + 1);
        } else {
          reject(err);
        }
      });
      srv.listen(port, '127.0.0.1', () => {
        nextPreviewPort = port + 1;
        resolve(port);
      });
    }

    tryListen(nextPreviewPort);
  });
}

function startNextPreviewServer(dir: string): Promise<number> {
  return new Promise((resolve) => {
    const port = nextPreviewPort++;
    const child = spawn('npx', ['next', 'start', '-p', String(port), '-H', '127.0.0.1'], {
      cwd: dir,
      shell: process.platform === 'win32',
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    setTimeout(() => resolve(port), 2200);
  });
}

interface Job {
  id: string;
  engine: ClonerEngine;
  format?: ExportFormat | undefined;
  url: string;
  outputName: string;
  status: 'queued' | 'running' | 'done' | 'error';
  events: ProgressEvent[];
  outputDir?: string | undefined;
  previewUrl?: string | undefined;
  error?: string | undefined;
  subscribers: Array<(event: ProgressEvent) => void>;
}

const jobs = new Map<string, Job>();
const JOBS_STORAGE_FILE = path.join(process.cwd(), 'output', '.jobs.json');

async function saveJobsToDisk(): Promise<void> {
  try {
    const dir = path.join(process.cwd(), 'output');
    await fs.mkdir(dir, { recursive: true });
    const serializable = Array.from(jobs.values()).map((j) => ({
      id: j.id,
      engine: j.engine,
      format: j.format,
      url: j.url,
      outputName: j.outputName,
      status: j.status === 'running' || j.status === 'queued' ? 'error' : j.status,
      outputDir: j.outputDir,
      previewUrl: j.previewUrl,
      error: j.status === 'running' || j.status === 'queued' ? 'Interrupted by server restart' : j.error,
      events: j.events.slice(-30),
    }));
    await fs.writeFile(JOBS_STORAGE_FILE, JSON.stringify(serializable, null, 2), 'utf-8');
  } catch {
    /* non-blocking */
  }
}

async function loadJobsFromDisk(): Promise<void> {
  try {
    const raw = await fs.readFile(JOBS_STORAGE_FILE, 'utf-8');
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item.id || !item.url) continue;
        let previewUrl: string | undefined = item.previewUrl || undefined;
        const engine: ClonerEngine = item.engine === 'jcodesmore' || item.engine === 'ogabriel' ? item.engine : 'ze-uncage';
        if (item.status === 'done' && item.outputDir && engine === 'ze-uncage') {
          try {
            await fs.stat(path.join(item.outputDir, 'index.html'));
            const port = await startPreviewServer(item.outputDir);
            previewUrl = `http://127.0.0.1:${port}`;
          } catch { /* ignore */ }
        }
        const job: Job = {
          id: item.id,
          engine,
          format: item.format,
          url: item.url,
          outputName: item.outputName || 'cloned-site',
          status: item.status,
          events: Array.isArray(item.events) ? item.events : [],
          outputDir: item.outputDir || undefined,
          previewUrl,
          error: item.error || undefined,
          subscribers: [],
        };
        jobs.set(job.id, job);
      }
    }
  } catch { /* none */ }
}

const MAX_CONCURRENT_JOBS = 3;
let runningJobsCount = 0;
const jobQueue: Array<() => void> = [];

function processNextQueueItem(): void {
  if (runningJobsCount >= MAX_CONCURRENT_JOBS || jobQueue.length === 0) return;
  const next = jobQueue.shift();
  if (next) {
    runningJobsCount++;
    next();
  }
}

function emit(job: Job, event: ProgressEvent): void {
  job.events.push(event);
  for (const sub of job.subscribers) {
    try { sub(event); } catch { /* ignore */ }
  }
}

function openBrowser(url: string): void {
  if (process.env.NO_OPEN === '1') return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  spawn(cmd, args as string[], { detached: true, windowsHide: false }).on('error', () => {});
}

function optionalInteger(body: Record<string, unknown>, key: string, minimum: number): number | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isInteger(num) || num < minimum) {
    throw new Error(`"${key}" must be an integer greater than or equal to ${minimum}`);
  }
  return num;
}

function optionalBoolean(body: Record<string, unknown>, key: string, defaultValue: boolean): boolean {
  const value = body[key];
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'boolean') throw new Error(`"${key}" must be a boolean`);
  return value;
}

export function parseCloneOptions(body: unknown): ExtractorOptions & {
  purge?: boolean;
  keepAnalytics?: boolean;
  engine: ClonerEngine;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Request body must be an object');
  const input = body as Record<string, unknown>;
  const purgeCss = optionalBoolean(input, 'purgeCss', false);
  const noPurge = optionalBoolean(input, 'noPurge', false);

  const rawEngine = typeof input.engine === 'string' ? input.engine.trim().toLowerCase() : 'ze-uncage';
  const engine: ClonerEngine =
    rawEngine === 'jcodesmore' ? 'jcodesmore' : rawEngine === 'ogabriel' ? 'ogabriel' : 'ze-uncage';

  const rawFormat = typeof input.format === 'string' ? input.format.trim().toLowerCase() : 'html';
  const format: ExportFormat =
    rawFormat === 'react-ts' ? 'react-ts' : rawFormat === 'react-js' ? 'react-js' : 'html';

  const opts: ExtractorOptions & { purge?: boolean; keepAnalytics?: boolean; engine: ClonerEngine } = {
    engine,
    format,
    headless: optionalBoolean(input, 'headless', true),
    safeMode: optionalBoolean(input, 'safeMode', false),
    skipDeps: optionalBoolean(input, 'skipDeps', false),
    purge: (purgeCss || input.noPurge === false) && !noPurge,
    keepAnalytics: optionalBoolean(input, 'keepAnalytics', false),
    respectRobots: optionalBoolean(input, 'respectRobots', true),
    priorityOnly: optionalBoolean(input, 'priorityOnly', false),
    cleanWatermarks: optionalBoolean(input, 'cleanWatermarks', true),
  };

  if (typeof input.customOutputDir === 'string' && input.customOutputDir.trim()) {
    opts.customOutputDir = input.customOutputDir.trim();
  }
  const maxPages = optionalInteger(input, 'maxPages', 1);
  const timeout = optionalInteger(input, 'timeout', 1000);
  const maxMemory = optionalInteger(input, 'maxMemory', 0);
  const maxDepth = optionalInteger(input, 'maxDepth', 0);
  if (maxPages !== undefined) opts.maxPages = maxPages;
  if (timeout !== undefined) opts.timeout = timeout;
  if (maxMemory !== undefined) opts.maxMemory = maxMemory;
  if (maxDepth !== undefined) opts.maxDepth = maxDepth;
  return opts;
}

export async function startWebUI({ port = Number(process.env.PORT) || 3000, hostname = 'localhost' }: WebUIOptions = {}): Promise<void> {
  await loadJobsFromDisk();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    const sendJSON = (status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    // GET /, /ze-uncage, /jcodesmore, /ogabriel → 3-in-1 Unified Hub UI
    if (req.method === 'GET' && ['/', '/ze-uncage', '/jcodesmore', '/ogabriel'].includes(pathname)) {
      void fs.readFile(UI_FILE, 'utf-8').then(
        (content) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
        },
        () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><h1>ZE-Uncage 3-in-1 Hub</h1><p>UI file not found.</p></body></html>');
        }
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/react-cloner-status') {
      void fs.readFile(REACT_STATUS_FILE, 'utf-8').then(
        (content) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(content); },
        () => { res.writeHead(404); res.end('Not found'); }
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/tos') {
      void fs.readFile(TOS_FILE, 'utf-8').then(
        (content) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(content); },
        () => { res.writeHead(404); res.end('Not found'); }
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/changelog') {
      void fs.readFile(CHANGELOG_FILE, 'utf-8').then(
        (content) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(content); },
        () => { res.writeHead(404); res.end('Not found'); }
      );
      return;
    }

    if (req.method === 'GET' && (pathname === '/bg.mp4' || pathname === '/bg2.mp4')) {
      fs.stat(BG_VIDEO_FILE).then(
        (s) => {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': s.size });
          createReadStream(BG_VIDEO_FILE).pipe(res);
        },
        () => sendJSON(404, { error: 'Video not found' })
      );
      return;
    }

    // GET /api/benchmark → live ports & status for the 3-engine benchmark
    if (req.method === 'GET' && pathname === '/api/benchmark') {
      const workspaceRoot = path.resolve(process.cwd(), '..');
      const checkDir = async (dir: string) => {
        try {
          const entries = await fs.readdir(dir);
          return entries.length > 0;
        } catch {
          return false;
        }
      };
      const [zeReady, jcReady, ogReady] = await Promise.all([
        checkDir(path.join(workspaceRoot, 'uncager clone')),
        checkDir(path.join(workspaceRoot, 'clone in JCodesMore')),
        checkDir(path.join(workspaceRoot, 'clone in ogabrielalonso')),
      ]);
      sendJSON(200, {
        targetUrl: 'https://resturanto.webflow.io/',
        hubUrl: `http://localhost:${port}`,
        clones: [
          { engine: 'ze-uncage', label: 'ZE-Uncage (Upgraded)', port: 4001, url: 'http://localhost:4001', ready: zeReady, folder: path.join(workspaceRoot, 'uncager clone') },
          { engine: 'jcodesmore', label: 'JCodesMore (Next.js 16)', port: 4002, url: 'http://localhost:4002', ready: jcReady, folder: path.join(workspaceRoot, 'clone in JCodesMore') },
          { engine: 'ogabriel', label: 'Ogabriel (Next.js 16 + Scripts)', port: 4003, url: 'http://localhost:4003', ready: ogReady, folder: path.join(workspaceRoot, 'clone in ogabrielalonso') },
        ],
      });
      return;
    }

    // GET /api/status → current job state or list of all jobs
    if (req.method === 'GET' && pathname === '/api/status') {
      const jobId = url.searchParams.get('jobId');
      if (jobId) {
        const job = jobs.get(jobId);
        if (!job) return sendJSON(404, { error: 'Job not found' });
        return sendJSON(200, {
          id: job.id,
          engine: job.engine,
          format: job.format,
          url: job.url,
          outputName: job.outputName,
          status: job.status,
          outputDir: job.outputDir,
          previewUrl: job.previewUrl,
          error: job.error,
          events: job.events.slice(-30),
        });
      }
      const allJobs = Array.from(jobs.values()).map((j) => ({
        id: j.id,
        engine: j.engine,
        format: j.format,
        url: j.url,
        outputName: j.outputName,
        status: j.status,
        outputDir: j.outputDir,
        previewUrl: j.previewUrl,
        error: j.error,
        events: j.events.slice(-20),
      }));
      return sendJSON(200, allJobs);
    }

    // GET /api/download?jobId=... → stream zip archive of cloned site
    if (req.method === 'GET' && pathname === '/api/download') {
      const jobId = url.searchParams.get('jobId');
      let targetDir = '';
      let zipName = 'exported-site.zip';

      if (jobId && jobs.has(jobId)) {
        const job = jobs.get(jobId)!;
        if (job.outputDir) {
          targetDir = job.outputDir;
          zipName = `${job.engine}-${job.outputName || 'exported-site'}.zip`;
        }
      }

      if (!targetDir) return sendJSON(400, { error: 'Valid "jobId" required' });

      try {
        const stat = await fs.stat(targetDir);
        if (!stat.isDirectory()) return sendJSON(404, { error: 'Folder not found' });

        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zipName}"`,
        });

        const archive = new ZipArchive({ zlib: { level: 6 } });
        archive.on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        archive.pipe(res);
        archive.glob('**/*', { cwd: targetDir, ignore: ['node_modules/**', '.next/**', '.git/**'] });
        await archive.finalize();
      } catch {
        sendJSON(404, { error: 'Output folder not found on disk' });
      }
      return;
    }

    // POST /api/clone → start or queue a clone job on ANY of the 3 engines
    if (req.method === 'POST' && pathname === '/api/clone') {
      const chunks: Buffer[] = [];
      let bodyBytes = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        bodyBytes += chunk.length;
        if (bodyBytes > 1_000_000) {
          tooLarge = true;
          chunks.length = 0;
          sendJSON(413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return;
        let body: any;
        try {
          body = bodyBytes ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {};
        } catch {
          return sendJSON(400, { error: 'Invalid JSON body' });
        }

        const urlInput = typeof body?.url === 'string' ? body.url : '';
        if (!urlInput.trim()) return sendJSON(400, { error: 'Missing "url" field' });

        let target = urlInput.trim();
        if (!target.startsWith('http://') && !target.startsWith('https://')) target = `https://${target}`;
        let outputName = typeof body.outputName === 'string' ? body.outputName : '';
        try {
          const parsedTarget = new URL(target);
          if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') throw new Error('Invalid protocol');
          outputName = outputName || parsedTarget.hostname;
        } catch {
          return sendJSON(400, { error: '"url" must be a valid HTTP or HTTPS URL' });
        }
        outputName = sanitizeFileName(outputName) || 'cloned-site';

        let opts: ReturnType<typeof parseCloneOptions>;
        try {
          opts = parseCloneOptions(body);
        } catch (error) {
          return sendJSON(400, { error: error instanceof Error ? error.message : String(error) });
        }

        const jobId = `${opts.engine}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const job: Job = {
          id: jobId,
          engine: opts.engine,
          format: opts.format,
          url: target,
          outputName,
          status: 'queued',
          events: [],
          subscribers: [],
        };
        jobs.set(jobId, job);
        void saveJobsToDisk();

        sendJSON(202, { jobId, engine: opts.engine, outputName });

        const executeJob = () => {
          job.status = 'running';
          void saveJobsToDisk();
          emit(job, { kind: 'phase', message: `Starting ${opts.engine} clone for ${target}` });

          const runPromise =
            opts.engine === 'jcodesmore'
              ? runJCodesMoreClone(target, outputName, {
                  customOutputDir: opts.customOutputDir,
                  maxPages: opts.maxPages,
                  cleanWatermarks: opts.cleanWatermarks,
                  onProgress: (ev) => emit(job, ev),
                }).then((r) => ({ outputDir: r.outputDir, isNext: true }))
              : opts.engine === 'ogabriel'
              ? runOgabrielClone(target, outputName, {
                  customOutputDir: opts.customOutputDir,
                  maxPages: opts.maxPages,
                  cleanWatermarks: opts.cleanWatermarks,
                  onProgress: (ev) => emit(job, ev),
                }).then((r) => ({ outputDir: r.outputDir, isNext: true }))
              : cloneSite(target, outputName, opts, (ev) => emit(job, ev)).then((r) => ({
                  outputDir: r.outputDir,
                  isNext: false,
                }));

          void runPromise
            .then(async ({ outputDir, isNext }) => {
              job.outputDir = outputDir;
              job.status = 'done';
              let previewUrl = '';
              try {
                const previewPort = isNext
                  ? await startNextPreviewServer(outputDir)
                  : await startPreviewServer(outputDir);
                previewUrl = `http://127.0.0.1:${previewPort}`;
                job.previewUrl = previewUrl;
              } catch (err: any) {
                console.error(`  ⚠️ Could not start preview server: ${err.message}`);
              }

              emit(job, {
                kind: 'done',
                message: previewUrl
                  ? `Clone complete! Preview running at ${previewUrl}`
                  : `Clone complete! Output saved to ${outputDir}`,
                previewUrl: previewUrl || undefined,
              });
              void saveJobsToDisk();
            })
            .catch((err: any) => {
              job.status = 'error';
              job.error = err instanceof Error ? err.message : String(err);
              emit(job, { kind: 'error', message: job.error });
              void saveJobsToDisk();
            })
            .finally(() => {
              runningJobsCount--;
              processNextQueueItem();
            });
        };

        if (runningJobsCount < MAX_CONCURRENT_JOBS) {
          runningJobsCount++;
          executeJob();
        } else {
          jobQueue.push(executeJob);
          emit(job, { kind: 'phase', message: 'Job queued — waiting for an available worker slot' });
        }
      });
      return;
    }

    // GET /api/events?jobId= → SSE stream
    if (req.method === 'GET' && pathname === '/api/events') {
      const jobId = url.searchParams.get('jobId');
      const job = jobId ? jobs.get(jobId) : null;
      if (!job) return sendJSON(404, { error: 'No job with that id' });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('data: {"kind":"phase","message":"connected"}\n\n');
      for (const event of job.events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      const onEvent = (event: ProgressEvent) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      job.subscribers.push(onEvent);
      req.on('close', () => {
        job.subscribers = job.subscribers.filter((s) => s !== onEvent);
      });
      return;
    }

    sendJSON(404, { error: 'Not found' });
  });

  server.on('error', (err: any) => {
    console.error(`  ❌ Web UI server error: ${err.message}`);
  });

  server.listen(port, hostname, () => {
    const addr = `http://${hostname}:${port}`;
    console.log(`  🚀 ZE-Uncage 3-in-1 Hub ready at ${addr}`);
    openBrowser(addr);
  });
}

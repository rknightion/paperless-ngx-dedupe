import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { startMockPaperless, stopMockPaperless } from '../fixtures/mock-paperless.ts';
import { seedDatabase } from '../fixtures/seed-data.ts';

interface TraceRow {
  index: number;
  metadata?: {
    timestamp?: number;
    action?: Record<string, unknown> | string | null;
    state?: {
      url?: string;
      branches?: number[];
    };
    snapshots?: Array<{
      index: number;
      name: string;
      value: unknown;
      time: number;
    }>;
    violations?: Array<Record<string, unknown>>;
  };
}

interface SpikeOptions {
  timeLimit: string;
  width: number;
  height: number;
  startPath: string;
  minSteps: number;
  exitOnViolation: boolean;
  stubCustomFields: boolean;
}

function parseArgs(argv: string[]): SpikeOptions {
  const opts: SpikeOptions = {
    timeLimit: '30s',
    width: 1024,
    height: 768,
    startPath: '/',
    minSteps: 100,
    exitOnViolation: false,
    stubCustomFields: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--time-limit' && next) {
      opts.timeLimit = next;
      i += 1;
    } else if (arg === '--width' && next) {
      opts.width = Number(next);
      i += 1;
    } else if (arg === '--height' && next) {
      opts.height = Number(next);
      i += 1;
    } else if (arg === '--start-path' && next) {
      opts.startPath = next.startsWith('/') ? next : `/${next}`;
      i += 1;
    } else if (arg === '--min-steps' && next) {
      opts.minSteps = Number(next);
      i += 1;
    } else if (arg === '--exit-on-violation') {
      opts.exitOnViolation = true;
    } else if (arg === '--stub-custom-fields') {
      opts.stubCustomFields = true;
    }
  }
  return opts;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startPaperlessProxyStub(port: number, upstreamPort: number): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/api/custom_fields/' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Api-Version': '5',
          'X-Version': '2.14.0',
        });
        res.end(
          JSON.stringify({
            count: 2,
            next: null,
            previous: null,
            results: [
              { id: 1, name: 'Invoice Number', data_type: 'string' },
              { id: 2, name: 'Amount', data_type: 'monetary' },
            ],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const upstreamRes = await fetch(`http://127.0.0.1:${upstreamPort}${req.url ?? '/'}`, {
        method: req.method,
        headers: Object.fromEntries(
          Object.entries(req.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
        body: ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : body,
      });
      const resHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'transfer-encoding') {
          resHeaders[key] = value;
        }
      });
      res.writeHead(upstreamRes.status, resHeaders);
      res.end(Buffer.from(await upstreamRes.arrayBuffer()));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

export const MOCK_AI_EXTRACTION_RESPONSE = {
  title: 'Mock Document Title',
  correspondent: 'Alice Corp',
  documentType: 'Invoice',
  tags: ['finance'],
  created: '2024-03-15',
  customFields: [],
  confidence: {
    title: 0.9,
    correspondent: 0.9,
    documentType: 0.9,
    tags: 0.9,
    created: 0.9,
  },
  evidence: 'Mocked local OpenAI stub response',
};

export function startMockOpenAiStub(port: number): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain request body
      }
      if (req.url?.includes('/responses') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_mock_1',
            object: 'response',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [
                  {
                    type: 'output_text',
                    text: JSON.stringify(MOCK_AI_EXTRACTION_RESPONSE),
                  },
                ],
              },
            ],
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              total_tokens: 150,
            },
          }),
        );
        return;
      }
      if (req.url?.includes('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_mock_1',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify(MOCK_AI_EXTRACTION_RESPONSE),
                },
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              total_tokens: 150,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function resolveBombadilBin(webRoot: string): string {
  const binPath = path.join(
    webRoot,
    'node_modules',
    '@antithesishq',
    'bombadil',
    'bin',
    'bombadil.js',
  );
  if (!existsSync(binPath)) {
    throw new Error(`Missing Bombadil CLI at ${binPath}. Run "just setup" first.`);
  }
  return binPath;
}

function resolveChromeBin(): string {
  if (process.env.CHROME && existsSync(process.env.CHROME)) {
    return process.env.CHROME;
  }
  const pwChrome = chromium.executablePath();
  if (pwChrome && existsSync(pwChrome)) {
    return pwChrome;
  }
  throw new Error(
    'No Chromium binary found. Set CHROME=/path/to/chrome or install Playwright Chromium.',
  );
}

async function waitForHealth(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) return;
    } catch {
      // server starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Web server at ${baseUrl} did not become healthy within 20s`);
}

function runCommand(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  streamOutput: boolean,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (streamOutput) process.stdout.write(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (streamOutput) process.stderr.write(text);
    });
    child.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export function buildIsolatedWebEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts: {
    webPort: number;
    baseUrl: string;
    paperlessProxyPort: number;
    openAiPort: number;
    dbPath: string;
  },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PORT: String(opts.webPort),
    HOST: '127.0.0.1',
    ORIGIN: opts.baseUrl,
    PAPERLESS_URL: `http://127.0.0.1:${opts.paperlessProxyPort}`,
    PAPERLESS_API_TOKEN: 'test-token-e2e',
    PAPERLESS_READ_ONLY: 'false',
    DATABASE_URL: opts.dbPath,
    LOG_LEVEL: 'info',
    AUTO_MIGRATE: 'true',
    APP_AUTH_MODE: 'none',
    AI_ENABLED: 'true',
    AI_OPENAI_API_KEY: 'test-key-local-stub',
    AI_OPENAI_BASE_URL: `http://127.0.0.1:${opts.openAiPort}/v1`,
    FARO_ENABLED: 'false',
    PYROSCOPE_ENABLED: 'false',
    PAPERLESS_METRICS_ENABLED: 'false',
  };

  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV']) {
    if (baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }

  return env;
}

export function isServer5xxLogLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { module?: unknown; status?: unknown };
      if (
        (parsed.module === undefined || parsed.module === 'http') &&
        typeof parsed.status === 'number'
      ) {
        return parsed.status >= 500 && parsed.status < 600;
      }
      return false;
    } catch {
      return false;
    }
  }
  return /\bHTTP\/\d\.\d"\s+5\d\d\b|\s5\d\d\s+\d+ms\b/.test(trimmed);
}

export function createServer5xxLineCounter(): {
  pushChunk: (chunk: string | Buffer) => number;
  flush: () => number;
  count: () => number;
} {
  let remainder = '';
  let total = 0;

  return {
    pushChunk(chunk: string | Buffer): number {
      const text = remainder + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      const lines = text.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        if (isServer5xxLogLine(line)) {
          total += 1;
        }
      }
      return total;
    },
    flush(): number {
      if (remainder && isServer5xxLogLine(remainder)) {
        total += 1;
      }
      remainder = '';
      return total;
    },
    count(): number {
      return total;
    },
  };
}

function actionKind(action: NonNullable<TraceRow['metadata']>['action']): string {
  if (action === null || action === undefined) return 'Initial';
  if (typeof action === 'string') return action;
  const keys = Object.keys(action);
  return keys[0] ?? 'Unknown';
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const webRoot = path.resolve(import.meta.dirname, '../..');
  const buildEntry = path.join(webRoot, 'build', 'index.js');
  if (!existsSync(buildEntry)) {
    throw new Error(`Missing built web server at ${buildEntry}. Run "just build" first.`);
  }

  const specPath = path.resolve(import.meta.dirname, 'spec.ts');
  const bombadilBin = resolveBombadilBin(webRoot);
  const chromeBin = resolveChromeBin();
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'paperless-bombadil-'));
  const dbPath = path.join(tempDir, 'spike.db');
  const tracePath = path.join(tempDir, 'trace.bin');
  const webPort = await getFreePort();
  const openAiPort = await getFreePort();
  const paperlessProxyPort = opts.stubCustomFields ? await getFreePort() : 18923;
  const baseUrl = `http://127.0.0.1:${webPort}`;

  let openAiServer: http.Server | null = null;
  let paperlessProxyServer: http.Server | null = null;
  let webProc: ReturnType<typeof spawn> | null = null;
  const server5xxCounter = createServer5xxLineCounter();

  try {
    await startMockPaperless();
    if (opts.stubCustomFields) {
      paperlessProxyServer = await startPaperlessProxyStub(paperlessProxyPort, 18923);
    }
    openAiServer = await startMockOpenAiStub(openAiPort);

    webProc = spawn('node', [buildEntry], {
      cwd: webRoot,
      env: buildIsolatedWebEnv(process.env, {
        webPort,
        baseUrl,
        paperlessProxyPort,
        openAiPort,
        dbPath,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    webProc.stdout?.on('data', (chunk: Buffer) => {
      server5xxCounter.pushChunk(chunk);
    });
    webProc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.trim()) process.stderr.write(`[web:err] ${text}`);
    });

    await waitForHealth(baseUrl);
    seedDatabase(dbPath, { documentCount: 15, groupCount: 3 });

    const bombadilArgs = [
      bombadilBin,
      'browser',
      'test',
      '--headless',
      '--no-sandbox',
      '--width',
      String(opts.width),
      '--height',
      String(opts.height),
      '--time-limit',
      opts.timeLimit,
      '--output-path',
      tracePath,
      '--output-path-overwrite',
    ];
    if (opts.exitOnViolation) {
      bombadilArgs.push('--exit-on-violation');
    }
    bombadilArgs.push(`${baseUrl}${opts.startPath}`, specPath);

    const startedAt = Date.now();
    const runResult = await runCommand(
      process.execPath,
      bombadilArgs,
      { ...process.env, CHROME: chromeBin },
      true,
    );
    const runtimeSec = (Date.now() - startedAt) / 1000;

    const traceDump = await runCommand(
      process.execPath,
      [bombadilBin, 'trace', '--json', tracePath],
      process.env,
      false,
    );
    if (traceDump.code !== 0) {
      throw new Error(`Failed to read Bombadil trace: ${traceDump.stderr}`);
    }

    const rows: TraceRow[] = traceDump.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TraceRow);

    const routes: Record<string, number> = {};
    const actions: Record<string, number> = {};
    const violationsByProperty: Record<string, number> = {};
    const distinctViolations = new Map<
      string,
      {
        property: string;
        firstStep: number;
        url: string;
        action: string;
        count: number;
        sampleDetail: Record<string, unknown>;
      }
    >();
    let violationStates = 0;
    const stateRows = rows.filter((row) => row.metadata?.state?.url);
    const maxOverflowPx = stateRows.reduce((max, row) => {
      const snap = (row.metadata?.snapshots ?? []).find((s) => s.name === 'horizontalOverflowPx');
      const val = typeof snap?.value === 'number' ? snap.value : 0;
      return Math.max(max, val);
    }, 0);

    for (const row of stateRows) {
      const meta = row.metadata!;
      const parsedUrl = new URL(meta.state!.url!);
      routes[parsedUrl.pathname] = (routes[parsedUrl.pathname] ?? 0) + 1;
      const kind = actionKind(meta.action);
      actions[kind] = (actions[kind] ?? 0) + 1;
      const rowViolations = meta.violations ?? [];
      if (rowViolations.length > 0) {
        violationStates += 1;
        for (const v of rowViolations) {
          const propName = typeof v.name === 'string' ? v.name : 'unknown';
          violationsByProperty[propName] = (violationsByProperty[propName] ?? 0) + 1;
          const snapshots =
            (
              v.violation as
                { Always?: { violation?: { False?: { snapshots?: unknown } } } } | undefined
            )?.Always?.violation?.False?.snapshots ?? v;
          const normalizedSnapshots = Array.isArray(snapshots)
            ? snapshots.map((s) =>
                s && typeof s === 'object' ? { name: s.name, value: s.value } : s,
              )
            : snapshots;
          const fingerprint = JSON.stringify({ propName, normalizedSnapshots });
          const existing = distinctViolations.get(fingerprint);
          if (existing) {
            existing.count += 1;
          } else {
            distinctViolations.set(fingerprint, {
              property: propName,
              firstStep: row.index,
              url: parsedUrl.pathname + parsedUrl.search,
              action: kind,
              count: 1,
              sampleDetail: v,
            });
          }
        }
      }
    }

    const server5xxResponses = server5xxCounter.flush();

    const summary = {
      timeLimit: opts.timeLimit,
      viewport: `${opts.width}x${opts.height}`,
      startPath: opts.startPath,
      stubCustomFields: opts.stubCustomFields,
      runtimeSeconds: Number(runtimeSec.toFixed(2)),
      bombadilExitCode: runResult.code,
      totalStates: stateRows.length,
      navigationSteps: Math.max(0, stateRows.length - 1),
      uniqueRoutesCount: Object.keys(routes).length,
      routesVisited: routes,
      actionCounts: actions,
      maxHorizontalOverflowPx: maxOverflowPx,
      server5xxResponses,
      violationStates,
      violationsByProperty,
      distinctViolationCount: distinctViolations.size,
      distinctViolations: [...distinctViolations.values()].slice(0, 15),
    };

    console.log('\n=== BOMBADIL SPIKE SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    if (stateRows.length - 1 < opts.minSteps) {
      throw new Error(
        `Executed ${stateRows.length - 1} steps, which is below --min-steps=${opts.minSteps}`,
      );
    }
    if (runResult.code !== 0) {
      process.exitCode = runResult.code;
    }
  } finally {
    if (webProc && !webProc.killed) {
      webProc.kill('SIGTERM');
    }
    if (openAiServer) {
      await new Promise<void>((resolve) => openAiServer?.close(() => resolve()));
    }
    if (paperlessProxyServer) {
      await new Promise<void>((resolve) => paperlessProxyServer?.close(() => resolve()));
    }
    await stopMockPaperless();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  void main();
}

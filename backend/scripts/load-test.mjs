/**
 * Deptrace local load/stress harness.
 *
 * Requires a production build first: `npm run build` in /backend.
 * Usage (from /backend):
 *   node scripts/load-test.mjs [--out=../load-test-results.json] [--repo=chalk/chalk]
 *
 * Starts the real Express app in isolated worker processes (one per scenario)
 * and exercises:
 *   - concurrency levels 1, 2, 3, 5 against MAX_CONCURRENT_ANALYSES=2
 *   - capacity 429 enforcement, then a recovery request after the burst
 *   - per-IP rate limiting (3 requests / 2s window) and reset after the window
 *
 * All requests go over localhost to the real POST /api/analyze endpoint, so
 * each successful request performs a real shallow git clone and repository
 * analysis. No external load is generated beyond the public GitHub clone.
 *
 * Note: the HTTP client (fetch) runs in the same worker process as the server,
 * so reported CPU/RSS include the tiny localhost client harness in addition to
 * the server work.
 */
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const scriptPath = fileURLToPath(import.meta.url);
const backendDir = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(backendDir, "..");
const require = createRequire(import.meta.url);

const CONCURRENCY_LEVELS = [1, 2, 3, 5];
const CAPACITY_LIMIT = 2;

function parseArgs(argv) {
  const args = {
    out: path.join(repoRoot, "load-test-results.json"),
    repo: "chalk/chalk",
    backendDist: "dist",
    worker: null,
    concurrency: null,
  };

  for (const raw of argv) {
    const [key, value] = raw.replace(/^--/, "").split("=");
    if (key === "out") args.out = path.resolve(process.cwd(), value);
    else if (key === "repo") args.repo = value;
    else if (key === "backend-dist") args.backendDist = value;
    else if (key === "worker") args.worker = value;
    else if (key === "concurrency") args.concurrency = Number(value);
    else throw new Error(`Unknown argument: ${raw}`);
  }

  return args;
}

function round(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mb(bytes) {
  return round(bytes / (1024 * 1024), 3);
}

function summarize(values) {
  const clean = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  const avg = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  const percentile = (p) => {
    const rank = Math.ceil((p / 100) * sorted.length);
    return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
  };
  return {
    n: clean.length,
    avg: round(avg),
    median: round(percentile(50)),
    p50: round(percentile(50)),
    p95: round(percentile(95)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  };
}

function requireDist(relativePath, distDir = "dist") {
  const baseDir = path.isAbsolute(distDir) ? distDir : path.join(backendDir, distDir);
  const absolutePath = path.join(baseDir, relativePath);
  if (!existsSync(absolutePath)) {
    throw new Error(
      `Missing built file ${path.relative(backendDir, absolutePath)}. Run "npm run build" in backend first.`,
    );
  }
  return require(absolutePath);
}

async function startServer(distDir = "dist") {
  const { createApp } = requireDist("app.js", distDir);
  const app = createApp();

  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.on("error", reject);
  });

  const address = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function stopServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function postAnalyze(baseUrl, repositoryUrl) {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl }),
    });
    const body = await response.json().catch(() => null);
    return {
      startedAt,
      totalMs: round(performance.now() - startedAt),
      status: response.status,
      errorCode: body?.error?.code ?? null,
      files: body?.stats?.totalFiles ?? null,
      nodes: body?.nodes?.length ?? null,
      edges: body?.edges?.length ?? null,
    };
  } catch (error) {
    return {
      startedAt,
      totalMs: round(performance.now() - startedAt),
      status: 0,
      errorCode: error?.message ?? String(error),
      files: null,
      nodes: null,
      edges: null,
    };
  }
}

async function runCapacityWorker(args) {
  const concurrency = Number(args.concurrency);
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error("Capacity worker requires a positive --concurrency");
  }

  const url = `https://github.com/${args.repo}`;
  const { server, baseUrl } = await startServer(args.backendDist);
  const health = await fetch(`${baseUrl}/health`);
  await health.json();

  const baselineRss = process.memoryUsage().rss;
  const cpuStart = process.cpuUsage();
  const burstStartedAt = performance.now();

  const burst = await Promise.all(
    Array.from({ length: concurrency }, () => postAnalyze(baseUrl, url)),
  );

  const burstWallMs = performance.now() - burstStartedAt;
  const cpuAfterBurst = process.cpuUsage(cpuStart);
  const rssAfterBurst = process.memoryUsage().rss;

  // Recovery: after the burst settles (including 429s), capacity must be
  // released and the next request must be accepted.
  const recovery = await postAnalyze(baseUrl, url);
  const cpuAfterRecovery = process.cpuUsage(cpuStart);
  const rssAfterRecovery = process.memoryUsage().rss;
  const maxRss = process.resourceUsage().maxRSS * 1024;

  await stopServer(server);

  const accepted = burst.filter((result) => result.status === 200);
  const rejected = burst.filter((result) => result.status === 429);
  const other = burst.filter((result) => result.status !== 200 && result.status !== 429);
  const cpuMs = (cpuAfterRecovery.user + cpuAfterRecovery.system) / 1000;

  return {
    kind: "capacity",
    concurrency,
    repositoryUrl: url,
    capacityLimit: CAPACITY_LIMIT,
    burst: {
      results: burst,
      wallMs: round(burstWallMs),
      acceptedCount: accepted.length,
      rejectedCount: rejected.length,
      otherCount: other.length,
      statusCounts: countStatuses(burst),
      latencyMs: summarize(burst.map((result) => result.totalMs)),
      acceptedLatencyMs: summarize(accepted.map((result) => result.totalMs)),
      rejectedLatencyMs: summarize(rejected.map((result) => result.totalMs)),
    },
    recovery: {
      result: recovery,
      accepted: recovery.status === 200,
    },
    memory: {
      baselineRssMB: mb(baselineRss),
      rssAfterBurstMB: mb(rssAfterBurst),
      rssAfterRecoveryMB: mb(rssAfterRecovery),
      maxRssMB: mb(maxRss),
      peakRssDeltaMB: mb(Math.max(0, maxRss - baselineRss)),
    },
    cpu: {
      burstCpuMs: round((cpuAfterBurst.user + cpuAfterBurst.system) / 1000),
      totalCpuMs: round(cpuMs),
      cpuPerSuccessfulRequestMs: round(cpuMs / Math.max(1, accepted.length + (recovery.status === 200 ? 1 : 0))),
    },
    assertions: {
      acceptedWithinCapacity: accepted.length === Math.min(concurrency, CAPACITY_LIMIT),
      overflowRejectedWith: rejected.every((result) => result.errorCode === "ANALYSIS_CAPACITY_EXCEEDED"),
      recoveryAccepted: recovery.status === 200,
    },
  };
}

async function runRateLimitWorker(args) {
  const url = "https://gitlab.com/example/invalid"; // rejected before cloning by URL validation
  const { server, baseUrl } = await startServer(args.backendDist);
  await (await fetch(`${baseUrl}/health`)).json();

  const windowStartedAt = performance.now();
  const firstWindow = [];

  for (let attempt = 0; attempt < 4; attempt += 1) {
    firstWindow.push(await postAnalyze(baseUrl, url));
  }

  await new Promise((resolve) => setTimeout(resolve, 2300));
  const afterReset = await postAnalyze(baseUrl, url);
  const elapsedMs = performance.now() - windowStartedAt;

  await stopServer(server);

  return {
    kind: "rate-limit",
    configured: {
      maxRequests: 3,
      windowMs: 2000,
    },
    testUrl: url,
    firstWindow,
    afterReset,
    elapsedMs: round(elapsedMs),
    assertions: {
      firstThreePassedLimiter:
        firstWindow.slice(0, 3).every((result) => result.status === 400) &&
        firstWindow.slice(0, 3).every((result) => result.errorCode === "INVALID_REPOSITORY_URL"),
      fourthRejectedWith429:
        firstWindow[3]?.status === 429 &&
        firstWindow[3]?.errorCode === "RATE_LIMIT_EXCEEDED",
      resetAfterWindow:
        afterReset.status === 400 && afterReset.errorCode === "INVALID_REPOSITORY_URL",
    },
  };
}

function countStatuses(results) {
  const counts = {};
  for (const result of results) {
    const key = String(result.status);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function spawnWorker(workerArgs, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...workerArgs], {
      cwd: backendDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker failed (${code}) ${workerArgs.join(" ")}\n${stderr || stdout}`));
        return;
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      try {
        resolve(JSON.parse(lines[lines.length - 1]));
      } catch (error) {
        reject(new Error(`Unable to parse worker output: ${error.message}\n${stdout}\n${stderr}`));
      }
    });
  });
}

function getRepoCommit(slug) {
  try {
    const output = execFileSync("git", ["ls-remote", `https://github.com/${slug}`, "HEAD"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    return output.trim().split(/\s+/)[0] ?? null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.worker === "capacity") {
    const result = await runCapacityWorker(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (args.worker === "rate-limit") {
    const result = await runRateLimitWorker(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const results = {
    meta: {
      generatedAt: new Date().toISOString(),
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      totalMemoryGB: round(os.totalmem() / 1024 ** 3, 2),
      repository: `https://github.com/${args.repo}`,
      repositoryCommit: getRepoCommit(args.repo),
      capacityLimit: CAPACITY_LIMIT,
      workerIsolation: "fresh Node child process per concurrency level / scenario",
      notes: [
        "Each accepted request performs a real shallow clone of the public repository over the network, then analyzes it.",
        "Burst requests are issued concurrently over localhost via fetch in the same worker process as the server, so CPU/RSS include the local test client.",
        "Peak RSS is process.resourceUsage().maxRSS for the worker; baselineRssMB is measured after server startup.",
        "Rate-limit scenario uses a non-GitHub URL rejected by validation (no clone); limiter runs before validation.",
      ],
    },
    capacity: [],
    rateLimit: null,
  };

  for (const level of CONCURRENCY_LEVELS) {
    process.stderr.write(`[load-test] concurrency=${level} (capacity=${CAPACITY_LIMIT})...\n`);
    try {
      const result = await spawnWorker(
        [
          "--worker=capacity",
          `--concurrency=${level}`,
          `--repo=${args.repo}`,
          `--backend-dist=${args.backendDist}`,
        ],
        {
          MAX_CONCURRENT_ANALYSES: String(CAPACITY_LIMIT),
          MAX_ANALYSES_PER_WINDOW: "1000",
          RATE_LIMIT_WINDOW_MS: "60000",
        },
      );
      results.capacity.push(result);
      process.stderr.write(
        `[load-test] concurrency=${level}: burst wall ${result.burst.wallMs}ms, statuses ${JSON.stringify(result.burst.statusCounts)}, recovery=${result.recovery.result.status}, peak RSS ${result.memory.maxRssMB}MB\n`,
      );
    } catch (error) {
      results.capacity.push({ kind: "capacity", concurrency: level, error: error.message });
      process.stderr.write(`[load-test] concurrency=${level} FAILED: ${error.message}\n`);
    }
  }

  process.stderr.write("[load-test] rate-limit 3 requests / 2s window + recovery after reset...\n");
  try {
    results.rateLimit = await spawnWorker(
      ["--worker=rate-limit", `--backend-dist=${args.backendDist}`],
      {
        MAX_CONCURRENT_ANALYSES: String(CAPACITY_LIMIT),
        MAX_ANALYSES_PER_WINDOW: "3",
        RATE_LIMIT_WINDOW_MS: "2000",
      },
    );
    process.stderr.write(
      `[load-test] rate-limit: statuses ${JSON.stringify(results.rateLimit.firstWindow.map((r) => r.status))}, afterReset=${results.rateLimit.afterReset.status}, assertions=${JSON.stringify(results.rateLimit.assertions)}\n`,
    );
  } catch (error) {
    results.rateLimit = { error: error.message };
    process.stderr.write(`[load-test] rate-limit FAILED: ${error.message}\n`);
  }

  const failures = [];
  for (const capacity of results.capacity) {
    if (capacity.error) {
      failures.push(`capacity=${capacity.concurrency}: ${capacity.error}`);
      continue;
    }
    for (const [name, passed] of Object.entries(capacity.assertions ?? {})) {
      if (!passed) failures.push(`capacity=${capacity.concurrency}: assertion ${name} failed`);
    }
  }
  for (const [name, passed] of Object.entries(results.rateLimit?.assertions ?? {})) {
    if (!passed) failures.push(`rate-limit: assertion ${name} failed`);
  }
  if (results.rateLimit?.error) failures.push(`rate-limit: ${results.rateLimit.error}`);

  results.success = failures.length === 0;
  results.failures = failures;

  await mkdir(path.dirname(args.out), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(results, null, 2)}\n`, "utf-8");
  process.stderr.write(`[load-test] wrote ${args.out}; failures=${failures.length}\n`);

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

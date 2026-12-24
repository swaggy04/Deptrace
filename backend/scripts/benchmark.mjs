/**
 * Deptrace reproducible benchmark harness.
 *
 * Requires a production build first: `npm run build` in /backend.
 * Usage (from /backend):
 *   node scripts/benchmark.mjs [--runs=10] [--real-runs=5] [--api-runs=3]
 *                              [--only=all|synthetic|real] [--out=../benchmark-results.json]
 *
 * Two benchmark families are reported separately and never mixed:
 *   1. Synthetic local fixtures in each requested source-size bin (no clone).
 *   2. Real public GitHub repositories (single clone for stage breakdown,
 *      repeated local processing runs, and repeated HTTP API end-to-end calls).
 *
 * Every size bin/repository runs in a fresh child process so peak RSS and CPU
 * are isolated per workload.
 */
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const backendDir = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(backendDir, "..");
const require = createRequire(import.meta.url);

const SYNTHETIC_BINS = [
  { id: "10-25", size: 20 },
  { id: "50-75", size: 60 },
  { id: "100-150", size: 125 },
  { id: "200-250", size: 225 },
  { id: "250-300", size: 275 },
];

const REAL_REPOS = [
  { slug: "chalk/chalk", label: "small / JS" },
  { slug: "hapijs/hapi", label: "medium / circular dependency" },
  { slug: "immerjs/immer", label: "medium / multiple cycles" },
  { slug: "pmndrs/valtio", label: "medium / TS path aliases" },
  { slug: "expressjs/express", label: "medium-large / JS" },
  { slug: "vercel/swr", label: "large / TSX / cycle" },
  { slug: "fastify/fastify", label: "near 300-file cap" },
];

function parseArgs(argv) {
  const args = {
    runs: 10,
    realRuns: 5,
    apiRuns: 3,
    only: "all",
    out: path.join(repoRoot, "benchmark-results.json"),
    backendDist: "dist",
    worker: null,
  };

  for (const raw of argv) {
    if (raw === "--worker-synthetic" || raw === "--worker-real") {
      args.worker = raw === "--worker-synthetic" ? "synthetic" : "real";
      continue;
    }
    const [key, value] = raw.replace(/^--/, "").split("=");
    if (key === "runs") args.runs = positiveInt(value, "runs");
    else if (key === "real-runs") args.realRuns = positiveInt(value, "real-runs");
    else if (key === "api-runs") args.apiRuns = positiveInt(value, "api-runs");
    else if (key === "only") args.only = value;
    else if (key === "out") args.out = path.resolve(process.cwd(), value);
    else if (key === "fixture") args.fixture = value;
    else if (key === "bin") args.bin = value;
    else if (key === "slug") args.slug = value;
    else if (key === "label") args.label = value;
    else if (key === "worker") args.worker = value;
    else if (key === "backend-dist") args.backendDist = value;
    else throw new Error(`Unknown argument: ${raw}`);
  }

  if (!["all", "synthetic", "real"].includes(args.only)) {
    throw new Error("--only must be all, synthetic, or real");
  }

  return args;
}

function positiveInt(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* Shared measurement helpers                                                 */
/* -------------------------------------------------------------------------- */

function percentileNearestRank(sorted, percentile) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function summarize(values) {
  const clean = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (clean.length === 0) return null;

  const sorted = [...clean].sort((a, b) => a - b);
  const avg = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  const variance =
    clean.length > 1
      ? clean.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (clean.length - 1)
      : 0;

  return {
    n: clean.length,
    avg: round(avg),
    median: round(percentileNearestRank(sorted, 50)),
    p50: round(percentileNearestRank(sorted, 50)),
    p95: round(percentileNearestRank(sorted, 95)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    stddev: round(Math.sqrt(variance)),
  };
}

function round(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mb(bytes) {
  return round(bytes / (1024 * 1024), 3);
}

async function spawnWorker(workerArgs, envOverrides = {}) {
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
        reject(
          new Error(
            `Worker exited with code ${code}: ${workerArgs.join(" ")}\n${stderr || stdout}`,
          ),
        );
        return;
      }

      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      const lastLine = lines[lines.length - 1];

      try {
        resolve(JSON.parse(lastLine));
      } catch (error) {
        reject(
          new Error(
            `Unable to parse worker output: ${error.message}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`,
          ),
        );
      }
    });
  });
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

async function timeAndSample(stage, samples, key) {
  const rssBefore = process.memoryUsage().rss;
  const startedAt = performance.now();
  const value = await stage();
  const durationMs = performance.now() - startedAt;
  const rssAfter = process.memoryUsage().rss;
  samples.push({ key, durationMs, rssBefore, rssAfter });
  return { value, durationMs };
}

async function measureProcessingRuns(repositoryPath, runs) {
  const { discoverSourceFiles } = requireDist("services/file-discovery.service.js");
  const { createDependencyGraph } = requireDist("services/dependency-analyzer.service.js");
  const { detectCycles } = requireDist("services/cycle-detection.service.js");
  const { createGraphViewModel } = requireDist("services/graph-view-model.service.js");

  const startRss = process.memoryUsage().rss;
  let peakSampledRss = startRss;
  const cpuStart = process.cpuUsage();
  const samples = [];
  let graphStats = null;
  let nodeCount = 0;
  let edgeCount = 0;
  let cycleCount = 0;
  let cycleSamples = [];

  for (let run = 0; run < runs; run += 1) {
    const runStartRss = process.memoryUsage().rss;
    const stageSamples = [];

    const { value: files, durationMs: discoverMs } = await timeAndSample(
      () => discoverSourceFiles(repositoryPath),
      stageSamples,
      "discover",
    );

    const { value: analysis, durationMs: graphMs } = await timeAndSample(
      () => createDependencyGraph(repositoryPath, files),
      stageSamples,
      "graph",
    );

    const { graph, stats } = analysis;

    const { value: cycles, durationMs: cyclesMs } = await timeAndSample(
      async () => detectCycles(graph),
      stageSamples,
      "cycles",
    );

    const { value: viewModel, durationMs: viewModelMs } = await timeAndSample(
      async () => createGraphViewModel(graph),
      stageSamples,
      "viewModel",
    );

    const { value: payloadBytes, durationMs: serializeMs } = await timeAndSample(
      async () =>
        Buffer.byteLength(
          JSON.stringify({
            nodes: viewModel.nodes,
            edges: viewModel.edges,
            cycles,
            stats,
          }),
        ),
      stageSamples,
      "serialize",
    );

    const rssAfter = process.memoryUsage().rss;
    peakSampledRss = Math.max(peakSampledRss, runStartRss, rssAfter, ...stageSamples.flatMap((s) => [s.rssBefore, s.rssAfter]));
    const totalMs = stageSamples.reduce((sum, sample) => sum + sample.durationMs, 0);

    samples.push({
      run: run + 1,
      discoverMs: round(discoverMs),
      graphMs: round(graphMs),
      cyclesMs: round(cyclesMs),
      viewModelMs: round(viewModelMs),
      serializeMs: round(serializeMs),
      totalMs: round(totalMs),
      files: files.length,
      nodes: graph.order,
      edges: graph.size,
      cycles: cycles.length,
      payloadBytes,
    });

    graphStats = stats;
    nodeCount = graph.order;
    edgeCount = graph.size;
    cycleCount = cycles.length;
    cycleSamples = cycles.slice(0, 3).map((cycle) => cycle.slice(0, 8));
  }

  const cpu = process.cpuUsage(cpuStart);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const maxRss = process.resourceUsage().maxRSS * 1024;
  const peakRss = Math.max(peakSampledRss, maxRss);

  const stages = {};
  for (const key of ["discover", "graph", "cycles", "viewModel", "serialize", "total"]) {
    const prop = key === "total" ? "totalMs" : `${key}Ms`;
    stages[key] = summarize(samples.map((sample) => sample[prop]));
  }

  return {
    runs,
    success: runs,
    failure: 0,
    files: samples[0]?.files ?? 0,
    nodes: nodeCount,
    edges: edgeCount,
    cycleCount,
    cycleSamples,
    graphStats,
    stages,
    memory: {
      baselineRssMB: mb(startRss),
      peakSampledRssMB: mb(peakSampledRss),
      maxRssMB: mb(maxRss),
      peakRssDeltaMB: mb(Math.max(0, peakRss - startRss)),
    },
    cpu: {
      totalCpuMs: round(cpuMs),
      cpuMsPerRun: round(cpuMs / runs),
      cpuToWallRatio: round(cpuMs / Math.max(1, samples.reduce((sum, s) => sum + s.totalMs, 0))),
    },
    samples,
  };
}

/* -------------------------------------------------------------------------- */
/* Worker modes                                                               */
/* -------------------------------------------------------------------------- */

async function runSyntheticWorker(args) {
  const originalLog = console.log;
  console.log = (...values) => console.error(...values);

  try {
    if (!args.fixture || !args.bin) {
      throw new Error("Synthetic worker requires --fixture and --bin");
    }
    const result = await measureProcessingRuns(args.fixture, args.runs);
    return { kind: "synthetic", bin: args.bin, ...result };
  } finally {
    console.log = originalLog;
  }
}

async function runRealWorker(args) {
  const originalLog = console.log;
  console.log = (...values) => console.error(...values);

  try {
    if (!args.slug) throw new Error("Real worker requires --slug");
    const url = `https://github.com/${args.slug}`;
    const { cloneRepository, cleanupRepository } = requireDist(
      "services/repository.service.js",
      args.backendDist,
    );
    const { promisify } = require("util");
    const { execFile } = require("child_process");
    const execFileAsync = promisify(execFile);

    let repositoryPath = null;

    try {
      const cloneStartedAt = performance.now();
      repositoryPath = await cloneRepository(url);
      const cloneMs = performance.now() - cloneStartedAt;

      let commit = null;
      try {
        const { stdout } = await execFileAsync("git", ["-C", repositoryPath, "rev-parse", "HEAD"], {
          timeout: 15_000,
        });
        commit = stdout.trim();
      } catch {
        commit = null;
      }

      const processing = await measureProcessingRuns(repositoryPath, args.realRuns);

      // API end-to-end measurement on the same local clone source, submitted
      // through the actual Express app so clone, cleanup, and serialization are
      // all included in user-perceived server time.
      const { createApp } = requireDist("app.js", args.backendDist);
      const { deleteAnalysis } = requireDist("services/analysis-store.service.js", args.backendDist);
      const app = createApp();

      const server = await new Promise((resolve, reject) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
        listener.on("error", reject);
      });

      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const apiSamples = [];
      let fileApiSample = null;

      try {
        for (let run = 0; run < args.apiRuns; run += 1) {
          const startedAt = performance.now();
          const response = await fetch(`${baseUrl}/api/analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ repositoryUrl: url }),
          });
          const body = await response.json();
          const totalMs = performance.now() - startedAt;

          apiSamples.push({
            run: run + 1,
            status: response.status,
            totalMs: round(totalMs),
            nodes: body.nodes?.length ?? 0,
            edges: body.edges?.length ?? 0,
            cycles: body.cycles?.length ?? 0,
            payloadBytes: Buffer.byteLength(JSON.stringify(body)),
            errorCode: body.error?.code ?? null,
          });

          if (response.status === 200) {
            if (run === args.apiRuns - 1) {
              const candidate =
                body.edges?.[0]?.target ??
                body.nodes.find((node) => node.id.includes("/"))?.id ??
                body.nodes[0]?.id;
              if (candidate) {
                const fileStartedAt = performance.now();
                const fileResponse = await fetch(
                  `${baseUrl}/api/analyze/${body.analysisId}/file/${encodeURIComponent(candidate)}`,
                );
                const fileBody = await fileResponse.json();
                fileApiSample = {
                  file: candidate,
                  status: fileResponse.status,
                  totalMs: round(performance.now() - fileStartedAt),
                  dependencies: fileBody.dependencies?.direct?.length ?? null,
                  dependents: fileBody.dependents?.direct?.length ?? null,
                };
              }
            }
            // Release every analysis so earlier API runs do not inflate the
            // memory footprint of later runs (the store is capped at 100).
            deleteAnalysis(body.analysisId);
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }

      return {
        kind: "real",
        slug: args.slug,
        label: args.label ?? null,
        repositoryUrl: url,
        commit,
        cloneMs: round(cloneMs),
        clone: { success: true, error: null },
        processing,
        api: {
          runs: args.apiRuns,
          success: apiSamples.filter((sample) => sample.status === 200).length,
          failure: apiSamples.filter((sample) => sample.status !== 200).length,
          totalMs: summarize(apiSamples.map((sample) => sample.totalMs)),
          samples: apiSamples,
          fileAnalysis: fileApiSample,
        },
      };
    } catch (error) {
      return {
        kind: "real",
        slug: args.slug,
        label: args.label ?? null,
        repositoryUrl: url,
        clone: { success: false, error: error?.code ?? error?.message ?? String(error) },
        error: error?.message ?? String(error),
      };
    } finally {
      if (repositoryPath) {
        await cleanupRepository(repositoryPath).catch(() => undefined);
      }
    }
  } finally {
    console.log = originalLog;
  }
}

/* -------------------------------------------------------------------------- */
/* Main orchestration                                                         */
/* -------------------------------------------------------------------------- */

async function createSyntheticFixture(root, size) {
  const files = [];
  const moduleNames = [];

  for (let index = 0; index < size; index += 1) {
    const directory = path.join("src", `module-${String(Math.floor(index / 25)).padStart(2, "0")}`);
    const extension = index % 17 === 0 ? "tsx" : "ts";
    const relativePath = path.posix.join(
      directory.replace(/\\/g, "/"),
      `file-${String(index).padStart(3, "0")}.${extension}`,
    );
    files.push(relativePath);
    moduleNames.push(relativePath.replace(/\.(tsx?|jsx?)$/i, ""));
  }

  function relativeImport(fromIndex, toIndex) {
    const fromDirectory = path.posix.dirname(files[fromIndex]);
    let relative = path.posix.relative(fromDirectory, moduleNames[toIndex]);
    if (!relative.startsWith(".")) relative = `./${relative}`;
    return relative;
  }

  for (let index = 0; index < size; index += 1) {
    const imports = new Set();

    if (index > 0) imports.add(relativeImport(index, index - 1));
    if (index >= 5 && index % 5 === 0) imports.add(relativeImport(index, index - 5));
    if (index >= 2 && index % 7 === 0) imports.add(relativeImport(index, index - 2));
    // Add a small 2-node cycle every 40 files.
    if (index > 0 && index % 40 === 0 && index + 1 < size) {
      imports.add(relativeImport(index, index + 1));
    }

    const lines = [];
    const importList = Array.from(imports);
    if (importList.length > 0) {
      lines.push(`import { fileIndex as previousFile } from ${JSON.stringify(importList[0])};`);
      for (const specifier of importList.slice(1)) {
        lines.push(`import { fileIndex as relatedFile } from ${JSON.stringify(specifier)};`);
      }
    }

    if (index % 11 === 0) {
      lines.push(`import React from "react";`);
    }
    if (index % 13 === 0) {
      lines.push(`import { readFileSync } from "node:fs";`);
    }
    if (index % 19 === 0) {
      lines.push(`const commonJsDependency = require(${JSON.stringify(relativeImport(index, index))});`);
    }
    if (index % 23 === 0 && index + 2 < size) {
      lines.push(`export const lazyImport = () => import(${JSON.stringify(relativeImport(index, index + 2))});`);
    }

    lines.push(`export const fileIndex = ${index};`);
    lines.push(`export const previous = ${importList.length > 0 ? 'typeof previousFile === "number" ? previousFile : null' : "null"};`);

    if (index % 17 === 0) {
      lines.push(`export function View${index}() { return <div data-index={fileIndex}>{fileIndex}</div>; }`);
    }

    const outputPath = path.join(root, ...files[index].split("/"));
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${lines.join("\n")}\n`, "utf-8");
  }

  return files;
}

function collectMeta(args) {
  let commit = null;
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    commit = null;
  }

  const cpus = os.cpus();
  return {
    generatedAt: new Date().toISOString(),
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    nodeVersion: process.version,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemoryGB: round(os.totalmem() / 1024 ** 3, 2),
    repoCommit: commit,
    config: {
      syntheticRunsPerBin: args.runs,
      realProcessingRunsPerRepo: args.realRuns,
      realApiRunsPerRepo: args.apiRuns,
      percentileMethod: "nearest-rank",
      stddevMethod: "sample (n-1)",
      syntheticBins: SYNTHETIC_BINS,
      realRepos: REAL_REPOS.map((repo) => `https://github.com/${repo.slug}`),
      workerIsolation: "fresh Node child process per bin/repository",
      notes: [
        "Synthetic benchmarks measure local processing only (no git clone, no network, no browser rendering).",
        "Real-repo processing runs reuse one local clone; cloneMs is a single shallow-clone measurement.",
        "Real-repo API runs POST to the real Express app over localhost; totalMs includes clone + analysis + JSON response, excludes browser rendering and network distance.",
        "Peak RSS is process.resourceUsage().maxRSS for the isolated worker (includes Node runtime and harness); baselineRssMB is measured before runs.",
        "CPU is process.cpuUsage() delta for the worker during processing runs; for API runs API CPU is included in worker maxRSS but API latency summary is wall-clock.",
      ],
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.worker === "synthetic") {
    const result = await runSyntheticWorker(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (args.worker === "real") {
    const result = await runRealWorker(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const workerEnv = {
    MAX_ANALYSES_PER_WINDOW: "1000",
    RATE_LIMIT_WINDOW_MS: "60000",
  };

  const results = {
    meta: collectMeta(args),
    synthetic: [],
    real: [],
  };

  if (args.only === "all" || args.only === "synthetic") {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "deptrace-bench-synthetic-"));

    try {
      for (const bin of SYNTHETIC_BINS) {
        const binRoot = path.join(fixtureRoot, bin.id);
        await mkdir(binRoot, { recursive: true });
        await createSyntheticFixture(binRoot, bin.size);
        process.stderr.write(`[benchmark] synthetic ${bin.id} (${bin.size} files), ${args.runs} runs...\n`);
        const workerResult = await spawnWorker(
          [
            "--worker=synthetic",
            `--fixture=${binRoot}`,
            `--bin=${bin.id}`,
            `--runs=${args.runs}`,
          ],
          workerEnv,
        );
        results.synthetic.push({
          bin: bin.id,
          requestedFiles: bin.size,
          ...workerResult,
        });
        process.stderr.write(
          `[benchmark] synthetic ${bin.id}: total avg ${workerResult.stages.total.avg}ms, p95 ${workerResult.stages.total.p95}ms, peak RSS ${workerResult.memory.maxRssMB}MB\n`,
        );
      }
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }

  if (args.only === "all" || args.only === "real") {
    for (const repo of REAL_REPOS) {
      process.stderr.write(
        `[benchmark] real ${repo.slug}: clone + ${args.realRuns} processing runs + ${args.apiRuns} API runs...\n`,
      );
      try {
        const workerResult = await spawnWorker(
          [
            "--worker=real",
            `--slug=${repo.slug}`,
            `--label=${repo.label}`,
            `--real-runs=${args.realRuns}`,
            `--api-runs=${args.apiRuns}`,
            `--backend-dist=${args.backendDist}`,
          ],
          workerEnv,
        );
        results.real.push(workerResult);
        if (workerResult.processing) {
          process.stderr.write(
            `[benchmark] real ${repo.slug}: files=${workerResult.processing.files}, processing avg ${workerResult.processing.stages.total.avg}ms, API avg ${workerResult.api.totalMs.avg}ms, commit=${workerResult.commit}\n`,
          );
        } else {
          process.stderr.write(`[benchmark] real ${repo.slug}: FAILED ${workerResult.error}\n`);
        }
      } catch (error) {
        results.real.push({
          kind: "real",
          slug: repo.slug,
          label: repo.label,
          repositoryUrl: `https://github.com/${repo.slug}`,
          clone: { success: false, error: error.message },
          error: error.message,
        });
        process.stderr.write(`[benchmark] real ${repo.slug}: FAILED ${error.message}\n`);
      }
    }
  }

  const failures = results.real
    .filter(
      (entry) =>
        entry.clone?.success === false ||
        (entry.processing && entry.processing.success !== entry.processing.runs) ||
        (entry.api && entry.api.failure > 0),
    )
    .map((entry) => entry.slug);

  results.success = failures.length === 0;
  results.failures = failures;

  await mkdir(path.dirname(args.out), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(results, null, 2)}\n`, "utf-8");
  process.stderr.write(`[benchmark] wrote ${args.out}; failures=${failures.length}\n`);

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import Graph from "graphology";
import type { NextFunction, Request, Response } from "express";

import { runtimeConfig } from "../config/runtime-config";
import { discoverSourceFiles } from "../services/file-discovery.service";
import {
  deleteAnalysis,
  getAnalysis,
  storeAnalysis,
} from "../services/analysis-store.service";
import { AnalysisLimiter } from "../services/analysis-limiter.service";
import { createAnalysisRateLimit } from "../middleware/analysis-rate-limit";
import { isApplicationError } from "../utils/application-error";

const originalConfig = { ...runtimeConfig };

function restoreConfig() {
  Object.assign(runtimeConfig, originalConfig);
}

async function withTempRepo(
  files: Record<string, string>,
  run: (repositoryPath: string) => Promise<void>,
) {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-limits-"));

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(repositoryPath, relativePath);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, content, "utf-8");
    }

    await run(repositoryPath);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
}

test("discovers source files and ignores vendor/build directories", async () => {
  await withTempRepo(
    {
      "src/main.ts": "export {};",
      "test/helper.js": "export {};",
      ".hidden/feature.tsx": "export {};",
      "README.md": "# docs",
      "styles.css": "body {}",
      "node_modules/pkg/index.js": "module.exports = {};",
      ".git/hooks.js": "// hook",
      ".next/server.js": "// generated",
      "dist/out.js": "// build",
      "build/out.js": "// build",
      "coverage/lcov.js": "// coverage",
    },
    async (repositoryPath) => {
      const files = await discoverSourceFiles(repositoryPath);
      assert.deepEqual(files.sort(), [
        ".hidden/feature.tsx",
        "src/main.ts",
        "test/helper.js",
      ]);
    },
  );
});

test("enforces the maximum source file limit", async () => {
  await withTempRepo(
    { "a.ts": "export {};", "b.ts": "export {};", "c.ts": "export {};" },
    async (repositoryPath) => {
      runtimeConfig.maxSourceFiles = 2;

      try {
        await assert.rejects(
          () => discoverSourceFiles(repositoryPath),
          (error: unknown) =>
            isApplicationError(error) &&
            error.code === "SOURCE_FILE_LIMIT_EXCEEDED" &&
            error.statusCode === 413,
        );
      } finally {
        restoreConfig();
      }
    },
  );
});

test("enforces the cumulative source size limit", async () => {
  await withTempRepo({ "large.ts": "export const value = 1;\n".repeat(100) }, async (repositoryPath) => {
    runtimeConfig.maxSourceSizeBytes = 50;

    try {
      await assert.rejects(
        () => discoverSourceFiles(repositoryPath),
        (error: unknown) =>
          isApplicationError(error) &&
          error.code === "SOURCE_SIZE_LIMIT_EXCEEDED" &&
          error.statusCode === 413,
      );
    } finally {
      restoreConfig();
    }
  });
});

test("does not follow symlinks/junctions outside the repository", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deptrace-symlink-"));

  try {
    const outside = path.join(root, "outside");
    const repositoryPath = path.join(root, "repo");
    await mkdir(outside);
    await mkdir(repositoryPath);
    await writeFile(path.join(outside, "leak.ts"), "export const secret = 1;", "utf-8");
    await writeFile(path.join(repositoryPath, "main.ts"), "export {};", "utf-8");

    await symlink(
      outside,
      path.join(repositoryPath, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const files = await discoverSourceFiles(repositoryPath);
    assert.deepEqual(files, ["main.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects discovery when already aborted", async () => {
  await withTempRepo({ "a.ts": "export {};" }, async (repositoryPath) => {
    const controller = new AbortController();
    const reason = new Error("discovery aborted");
    controller.abort(reason);

    await assert.rejects(
      () => discoverSourceFiles(repositoryPath, controller.signal),
      (error: unknown) => error === reason,
    );
  });
});

test("analysis store expires entries by TTL and prunes oldest entries", async () => {
  try {
    runtimeConfig.analysisTtlMs = 60;
    runtimeConfig.maxStoredAnalyses = 100;

    const graph = new Graph();
    graph.addNode("a.ts");
    const analysisId = storeAnalysis(graph);

    assert.equal(getAnalysis(analysisId), graph);

    await new Promise((resolve) => setTimeout(resolve, 140));

    assert.equal(getAnalysis(analysisId), undefined);
    assert.equal(deleteAnalysis(analysisId), false);

    runtimeConfig.analysisTtlMs = 60_000;
    runtimeConfig.maxStoredAnalyses = 2;

    const first = storeAnalysis(new Graph());
    const second = storeAnalysis(new Graph());
    const third = storeAnalysis(new Graph());

    assert.equal(getAnalysis(first), undefined);
    assert.ok(getAnalysis(second));
    assert.ok(getAnalysis(third));

    assert.equal(deleteAnalysis(second), true);
    assert.equal(deleteAnalysis(third), true);
  } finally {
    restoreConfig();
  }
});

test("rate limiter enforces per-IP limits and resets after the window", async () => {
  const middleware = createAnalysisRateLimit({ maxRequests: 2, windowMs: 80 });
  const errors: unknown[] = [];
  const res = {} as Response;
  const makeReq = (ip: string) =>
    ({ ip, socket: { remoteAddress: ip } }) as unknown as Request;
  const next = (error?: unknown) => {
    if (error) {
      errors.push(error);
    }
  };

  middleware(makeReq("203.0.113.1"), res, next as NextFunction);
  middleware(makeReq("203.0.113.1"), res, next as NextFunction);
  assert.equal(errors.length, 0);

  middleware(makeReq("203.0.113.1"), res, next as NextFunction);
  assert.equal(errors.length, 1);
  assert.equal(isApplicationError(errors[0]) && errors[0].code, "RATE_LIMIT_EXCEEDED");
  assert.equal(isApplicationError(errors[0]) && errors[0].statusCode, 429);

  middleware(makeReq("203.0.113.2"), res, next as NextFunction);
  assert.equal(errors.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 120));

  middleware(makeReq("203.0.113.1"), res, next as NextFunction);
  assert.equal(errors.length, 1);
});

test("concurrency limiter enforces capacity and releases idempotently", () => {
  const limiter = new AnalysisLimiter(2);

  const releaseOne = limiter.tryAcquire();
  const releaseTwo = limiter.tryAcquire();

  assert.ok(releaseOne);
  assert.ok(releaseTwo);
  assert.equal(limiter.tryAcquire(), null);

  releaseOne();
  releaseOne();
  const releaseThree = limiter.tryAcquire();
  assert.ok(releaseThree);
  assert.equal(limiter.tryAcquire(), null);

  releaseTwo();
  releaseThree();
  const releaseFour = limiter.tryAcquire();
  assert.ok(releaseFour);
  releaseFour();
});

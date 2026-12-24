import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import Graph from "graphology";

import { runtimeConfig } from "../config/runtime-config";
import { deleteAnalysis, storeAnalysis } from "../services/analysis-store.service";

let server: Server;
let baseUrl: string;
const createdAnalysisIds: string[] = [];

before(async () => {
  // Keep route-level rate limiting out of the way; dedicated limiter tests
  // cover rate-limit behavior, and this file exercises HTTP validation.
  runtimeConfig.maxAnalysesPerWindow = 1000;
  runtimeConfig.rateLimitWindowMs = 60_000;

  const { createApp } = await import("../app");
  const app = createApp();

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  for (const analysisId of createdAnalysisIds) {
    deleteAnalysis(analysisId);
  }

  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("health endpoint responds with JSON", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("CORS configuration allows the configured frontend origin", async () => {
  const response = await fetch(`${baseUrl}/health`, {
    headers: { Origin: "http://localhost:3000" },
  });

  assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");

  const preflight = await fetch(`${baseUrl}/api/analyze`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:3000",
      "Access-Control-Request-Method": "POST",
    },
  });
  assert.equal(preflight.status, 204);
});

test("rejects invalid analyze request bodies with structured JSON errors", async () => {
  const missing = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);
  const missingBody = (await missing.json()) as { error?: { code?: string } };
  assert.equal(missingBody.error?.code, "INVALID_REQUEST");

  const nonString = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repositoryUrl: 123 }),
  });
  assert.equal(nonString.status, 400);

  const malformed = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  const malformedBody = (await malformed.json()) as { error?: { code?: string } };
  assert.equal(malformedBody.error?.code, "INVALID_JSON");

  const oversized = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repositoryUrl: "x".repeat(20_000) }),
  });
  assert.equal(oversized.status, 413);
  const oversizedBody = (await oversized.json()) as { error?: { code?: string } };
  assert.equal(oversizedBody.error?.code, "REQUEST_BODY_TOO_LARGE");
});

test("rejects invalid GitHub URLs with 400 and no internal details", async () => {
  for (const repositoryUrl of [
    "https://gitlab.com/owner/repo",
    "http://github.com/owner/repo",
    "https://github.com/owner/repo/issues",
    "https://github.com/owner/repo?tab=readme",
  ]) {
    const response = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl }),
    });
    const body = (await response.json()) as {
      error?: { code?: string; message?: string };
    };

    assert.equal(response.status, 400);
    assert.equal(body.error?.code, "INVALID_REPOSITORY_URL");
    assert.equal(JSON.stringify(body).includes("traceon-"), false);
  }
});

test("serves file analysis for stored graphs and rejects unknown files", async () => {
  const graph = new Graph({ type: "directed" });
  graph.addNode("src/App.tsx");
  graph.addNode("src/utils.ts");
  graph.addNode("src/helper.ts");
  graph.addEdge("src/App.tsx", "src/utils.ts");
  graph.addEdge("src/utils.ts", "src/helper.ts");

  const analysisId = storeAnalysis(graph);
  createdAnalysisIds.push(analysisId);

  const encodedPath = encodeURIComponent("src/utils.ts");
  const response = await fetch(
    `${baseUrl}/api/analyze/${analysisId}/file/${encodedPath}`,
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    file: string;
    dependencies: { direct: string[]; transitive: string[] };
    dependents: { direct: string[]; transitive: string[] };
    impact: { affectedFiles: string[] };
  };

  assert.equal(body.file, "src/utils.ts");
  assert.deepEqual(body.dependencies.direct, ["src/helper.ts"]);
  assert.deepEqual(body.dependencies.transitive, ["src/helper.ts"]);
  assert.deepEqual(body.dependents.direct, ["src/App.tsx"]);
  assert.deepEqual(body.dependents.transitive, ["src/App.tsx"]);
  assert.deepEqual(body.impact.affectedFiles, ["src/App.tsx"]);

  const missingFile = await fetch(
    `${baseUrl}/api/analyze/${analysisId}/file/${encodeURIComponent("../package.json")}`,
  );
  assert.equal(missingFile.status, 404);
  const missingFileBody = (await missingFile.json()) as { error?: { code?: string } };
  assert.equal(missingFileBody.error?.code, "FILE_NOT_FOUND");

  const unknownAnalysis = await fetch(
    `${baseUrl}/api/analyze/does-not-exist/file/${encodedPath}`,
  );
  assert.equal(unknownAnalysis.status, 404);
});

test("returns 404 for unknown routes", async () => {
  const response = await fetch(`${baseUrl}/api/unknown`);
  assert.equal(response.status, 404);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { createDependencyGraph } from "../services/dependency-analyzer.service";
import { detectCycles } from "../services/cycle-detection.service";
import {
  getDependencies,
  getDependents,
  getTransitiveDependencies,
  getTransitiveDependents,
} from "../services/dependency-query.service";
import { analyzeFile } from "../services/file-analysis.service";
import { analyzeImpact } from "../services/impact-analysis.service";
import { createGraphViewModel } from "../services/graph-view-model.service";
import { isApplicationError } from "../utils/application-error";

const fixtureFiles: Record<string, string> = {
  "entry.ts": `
    import "./a";
    import "./b";
    export * from "./c";
    require("./self");
    import("./dynamic");
    import React from "react";
    import fs from "node:fs";
    import "./missing";
  `,
  "a.ts": `import "./b";`,
  "b.ts": `import "./c";`,
  "c.ts": `import "./a";`,
  "self.ts": `import "./self";`,
  "dynamic.ts": `export const lazy = true;`,
  "pair1.ts": `import "./pair2";`,
  "pair2.ts": `import "./pair1";`,
  "isolated.ts": `export const isolated = true;`,
};

async function createFixture() {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-graph-"));

  for (const [relativePath, content] of Object.entries(fixtureFiles)) {
    await writeFile(path.join(repositoryPath, relativePath), content, "utf-8");
  }

  return repositoryPath;
}

test("builds a manually verifiable dependency graph with cycles and isolated nodes", async () => {
  const repositoryPath = await createFixture();

  try {
    const files = Object.keys(fixtureFiles);
    const analysis = await createDependencyGraph(repositoryPath, files);
    const { graph, stats } = analysis;

    assert.equal(graph.order, 9);
    assert.equal(graph.size, 11);

    assert.equal(graph.hasEdge("entry.ts", "a.ts"), true);
    assert.equal(graph.hasEdge("entry.ts", "b.ts"), true);
    assert.equal(graph.hasEdge("entry.ts", "c.ts"), true);
    assert.equal(graph.hasEdge("entry.ts", "self.ts"), true);
    assert.equal(graph.hasEdge("entry.ts", "dynamic.ts"), true);
    assert.equal(graph.hasEdge("a.ts", "b.ts"), true);
    assert.equal(graph.hasEdge("b.ts", "c.ts"), true);
    assert.equal(graph.hasEdge("c.ts", "a.ts"), true);
    assert.equal(graph.hasEdge("self.ts", "self.ts"), true);
    assert.equal(graph.hasEdge("pair1.ts", "pair2.ts"), true);
    assert.equal(graph.hasEdge("pair2.ts", "pair1.ts"), true);
    assert.equal(graph.hasEdge("isolated.ts", "entry.ts"), false);

    assert.equal(stats.totalFiles, 9);
    assert.equal(stats.parsedFiles, 9);
    assert.equal(stats.failedFiles, 0);
    assert.equal(stats.resolvedInternalImports, 11);
    assert.equal(stats.unresolvedImports, 1);
    assert.equal(stats.externalImports, 0);
    assert.deepEqual(stats.unresolvedRelativeImportSpecifiers, ["./missing"]);
    assert.equal(stats.relativeImports, 12);
    assert.equal(stats.packageImports, 1);
    assert.equal(stats.builtinImports, 1);

    assert.deepEqual(detectCycles(graph), [
      ["a.ts", "b.ts", "c.ts"],
      ["pair1.ts", "pair2.ts"],
      ["self.ts"],
    ]);

    assert.deepEqual(
      [...getDependencies(graph, "entry.ts")].sort(),
      ["a.ts", "b.ts", "c.ts", "dynamic.ts", "self.ts"],
    );
    assert.deepEqual(
      [...getDependents(graph, "c.ts")].sort(),
      ["b.ts", "entry.ts"],
    );

    assert.deepEqual(
      [...getTransitiveDependencies(graph, "entry.ts")].sort(),
      ["a.ts", "b.ts", "c.ts", "dynamic.ts", "self.ts"],
    );
    assert.equal(getTransitiveDependencies(graph, "entry.ts").includes("entry.ts"), false);

    assert.deepEqual(
      [...getTransitiveDependents(graph, "c.ts")].sort(),
      ["a.ts", "b.ts", "entry.ts"],
    );
    assert.equal(getTransitiveDependents(graph, "c.ts").includes("c.ts"), false);

    assert.deepEqual(
      [...analyzeFile(graph, "c.ts").impact.affectedFiles].sort(),
      ["a.ts", "b.ts", "entry.ts"],
    );
    assert.deepEqual(
      [...analyzeImpact(graph, "c.ts").affectedFiles].sort(),
      ["a.ts", "b.ts", "entry.ts"],
    );

    assert.deepEqual(getDependencies(graph, "self.ts"), ["self.ts"]);
    assert.deepEqual(getTransitiveDependencies(graph, "self.ts"), []);
    assert.deepEqual(getTransitiveDependents(graph, "self.ts"), ["entry.ts"]);
    assert.deepEqual(getTransitiveDependencies(graph, "a.ts").sort(), ["b.ts", "c.ts"]);
    assert.deepEqual(getTransitiveDependents(graph, "a.ts").sort(), ["b.ts", "c.ts", "entry.ts"]);

    const viewModel = createGraphViewModel(graph);
    assert.equal(viewModel.nodes.length, 9);
    assert.equal(viewModel.edges.length, 11);
    assert.deepEqual(
      viewModel.nodes.find((node) => node.id === "entry.ts"),
      { id: "entry.ts", label: "entry.ts" },
    );
    assert.equal(
      viewModel.edges.some(
        (edge) => edge.source === "entry.ts" && edge.target === "dynamic.ts",
      ),
      true,
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("returns safe empty results for unknown files", () => {
  return createFixture().then(async (repositoryPath) => {
    try {
      const { graph } = await createDependencyGraph(repositoryPath, Object.keys(fixtureFiles));

      assert.deepEqual(getDependencies(graph, "unknown.ts"), []);
      assert.deepEqual(getDependents(graph, "unknown.ts"), []);
      assert.deepEqual(getTransitiveDependencies(graph, "unknown.ts"), []);
      assert.deepEqual(getTransitiveDependents(graph, "unknown.ts"), []);
      assert.deepEqual(analyzeImpact(graph, "unknown.ts"), {
        changedFile: "unknown.ts",
        affectedFiles: [],
      });

      const analysis = analyzeFile(graph, "unknown.ts");
      assert.equal(analysis.file, "unknown.ts");
      assert.deepEqual(analysis.dependencies, { direct: [], transitive: [] });
      assert.deepEqual(analysis.dependents, { direct: [], transitive: [] });
      assert.deepEqual(analysis.impact, { affectedFiles: [] });
    } finally {
      await rm(repositoryPath, { recursive: true, force: true });
    }
  });
});

test("aborts graph construction when the signal is already aborted", async () => {
  const repositoryPath = await createFixture();
  const controller = new AbortController();
  controller.abort(new Error("stop-now"));

  try {
    await assert.rejects(
      () => createDependencyGraph(repositoryPath, Object.keys(fixtureFiles), controller.signal),
      (error: unknown) => isApplicationError(error) || (error instanceof Error && error.message === "stop-now"),
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

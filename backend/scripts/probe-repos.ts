/**
 * Audit helper: clones a list of public repositories and prints source-file
 * counts, graph statistics and detected cycles. Used to select deterministic
 * real-world test repositories for E2E tests and benchmarks.
 *
 * Usage: npx tsx scripts/probe-repos.ts <owner/repo> [<owner/repo> ...]
 */
import { cloneRepository, cleanupRepository } from "../src/services/repository.service";
import { discoverSourceFiles } from "../src/services/file-discovery.service";
import { createDependencyGraph } from "../src/services/dependency-analyzer.service";
import { detectCycles } from "../src/services/cycle-detection.service";

async function main() {
  const slugs = process.argv.slice(2);

  if (slugs.length === 0) {
    console.error("Usage: npx tsx scripts/probe-repos.ts <owner/repo> [...]");
    process.exitCode = 2;
    return;
  }

  for (const slug of slugs) {
    const url = `https://github.com/${slug}`;
    const startedAt = performance.now();
    let repositoryPath: string | null = null;

    try {
      const cloneStartedAt = performance.now();
      repositoryPath = await cloneRepository(url);
      const cloneMs = performance.now() - cloneStartedAt;

      const files = await discoverSourceFiles(repositoryPath);
      const graphStartedAt = performance.now();
      const { graph, stats } = await createDependencyGraph(repositoryPath, files);
      const graphMs = performance.now() - graphStartedAt;
      const cycles = detectCycles(graph);
      const totalMs = performance.now() - startedAt;

      console.log(
        JSON.stringify({
          repository: url,
          files: files.length,
          cloneMs: Math.round(cloneMs),
          graphMs: Math.round(graphMs),
          totalMs: Math.round(totalMs),
          nodes: graph.order,
          edges: graph.size,
          parsedFiles: stats.parsedFiles,
          failedFiles: stats.failedFiles,
          resolvedInternalImports: stats.resolvedInternalImports,
          unresolvedImports: stats.unresolvedImports,
          cycleCount: cycles.length,
          cycles: cycles.slice(0, 5),
        }),
      );
    } catch (error) {
      const typedError = error as { code?: string; message?: string };
      console.log(
        JSON.stringify({
          repository: url,
          error: typedError.code ?? typedError.message ?? String(error),
        }),
      );
    } finally {
      if (repositoryPath) {
        await cleanupRepository(repositoryPath).catch(() => undefined);
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

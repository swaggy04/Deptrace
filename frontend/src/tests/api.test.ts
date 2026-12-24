import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeFile, analyzeRepository, type AnalyzeResponse } from "../lib/api";

const analyzeResponse: AnalyzeResponse = {
  analysisId: "analysis-1",
  cycles: [],
  nodes: [{ id: "src/App.tsx", label: "src/App.tsx" }],
  edges: [],
  stats: {
    totalFiles: 1,
    parsedFiles: 1,
    failedFiles: 0,
    resolvedImports: 0,
    resolvedInternalImports: 0,
    externalImports: 0,
    unresolvedImports: 0,
    relativeImports: 0,
    packageImports: 0,
    builtinImports: 0,
    unresolvedImportSpecifiers: [],
    unresolvedRelativeImportSpecifiers: [],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("frontend API client", () => {
  it("posts the repository URL and returns the validated analysis response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => analyzeResponse,
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await analyzeRepository("https://github.com/chalk/chalk");

    expect(result).toEqual(analyzeResponse);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3001/api/analyze",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryUrl: "https://github.com/chalk/chalk",
        }),
      }),
    );
  });

  it("surfaces backend error messages and rejects malformed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: { code: "SOURCE_FILE_LIMIT_EXCEEDED", message: "Too many files." },
        }),
      }),
    );

    await expect(
      analyzeRepository("https://github.com/example/huge"),
    ).rejects.toThrow("Too many files.");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invalid: true }),
      }),
    );

    await expect(
      analyzeRepository("https://github.com/example/repo"),
    ).rejects.toThrow("Backend returned an invalid analysis response");
  });

  it("encodes file paths and forwards abort signals", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        file: "src/components/App.tsx",
        dependencies: { direct: [], transitive: [] },
        dependents: { direct: [], transitive: [] },
        impact: { affectedFiles: [] },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const result = await analyzeFile(
      "analysis-1",
      "src/components/App.tsx",
      controller.signal,
    );

    expect(result.file).toBe("src/components/App.tsx");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3001/api/analyze/analysis-1/file/src%2Fcomponents%2FApp.tsx",
      { signal: controller.signal },
    );
  });

  it("extracts string and object error payloads for file analysis", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: "Analysis not found" }),
      }),
    );

    await expect(analyzeFile("missing", "src/App.tsx")).rejects.toThrow(
      "Analysis not found",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: { code: "FILE_NOT_FOUND", message: "The requested file is not part of this analysis." },
        }),
      }),
    );

    await expect(analyzeFile("analysis-1", "src/missing.ts")).rejects.toThrow(
      "The requested file is not part of this analysis.",
    );
  });
});

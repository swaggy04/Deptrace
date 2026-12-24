import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AnalyzeResponse } from "../lib/api";

const { analyzeRepositoryMock, createReactFlowGraphMock } = vi.hoisted(() => ({
  analyzeRepositoryMock: vi.fn(),
  createReactFlowGraphMock: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  analyzeRepository: analyzeRepositoryMock,
}));

vi.mock("../lib/graph-adapter", () => ({
  createReactFlowGraph: createReactFlowGraphMock,
}));

vi.mock("../components/GraphCanvas", () => ({
  default: (props: {
    repositoryUrl: string;
    setRepositoryUrl: (value: string) => void;
    onAnalyze: () => Promise<void>;
    analyzing: boolean;
    arrangingMap?: boolean;
    nodes: Array<{ id: string }>;
    edges: unknown[];
    analysisId: string | null;
    cycles: string[][];
    stats: { totalFiles: number } | null;
  }) => (
    <div>
      <input
        aria-label="Repository URL"
        value={props.repositoryUrl}
        onChange={(event) => props.setRepositoryUrl(event.target.value)}
      />
      <button type="button" onClick={() => void props.onAnalyze()}>
        Analyze
      </button>
      <div data-testid="status">
        {props.arrangingMap
          ? "Arranging your code map..."
          : props.analyzing
            ? "Building your code map..."
            : "Ready"}
      </div>
      <div data-testid="state">
        {JSON.stringify({
          analyzing: props.analyzing,
          arrangingMap: Boolean(props.arrangingMap),
          nodeCount: props.nodes.length,
          edgeCount: props.edges.length,
          analysisId: props.analysisId,
          cycleCount: props.cycles.length,
          totalFiles: props.stats?.totalFiles ?? null,
        })}
      </div>
    </div>
  ),
}));

import Home from "../app/page";

const analysisResponse: AnalyzeResponse = {
  analysisId: "analysis-1",
  cycles: [["src/a.ts", "src/b.ts"]],
  nodes: [
    { id: "src/a.ts", label: "src/a.ts" },
    { id: "src/b.ts", label: "src/b.ts" },
  ],
  edges: [{ id: "e1", source: "src/a.ts", target: "src/b.ts" }],
  stats: {
    totalFiles: 2,
    parsedFiles: 2,
    failedFiles: 0,
    resolvedImports: 1,
    resolvedInternalImports: 1,
    externalImports: 0,
    unresolvedImports: 0,
    relativeImports: 1,
    packageImports: 0,
    builtinImports: 0,
    unresolvedImportSpecifiers: [],
    unresolvedRelativeImportSpecifiers: [],
  },
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Deptrace page submission flow", () => {
  it("requires a repository URL before calling the backend", async () => {
    render(<Home />);

    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    expect(await screen.findByText("Repository URL is required")).toBeInTheDocument();
    expect(analyzeRepositoryMock).not.toHaveBeenCalled();
  });

  it("shows loading state, analyzes a trimmed URL, and publishes graph results", async () => {
    let resolveAnalysis!: (value: AnalyzeResponse) => void;
    const pending = new Promise<AnalyzeResponse>((resolve) => {
      resolveAnalysis = resolve;
    });

    analyzeRepositoryMock.mockReturnValue(pending);
    createReactFlowGraphMock.mockResolvedValue({
      nodes: [{ id: "src/a.ts" }, { id: "src/b.ts" }],
      edges: [{ id: "e1" }],
    });

    render(<Home />);

    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "  https://github.com/chalk/chalk  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    await waitFor(() => {
      expect(screen.getByTestId("state").textContent).toContain('"analyzing":true');
    });

    resolveAnalysis(analysisResponse);

    await waitFor(() => {
      expect(screen.getByTestId("state").textContent).toContain('"analyzing":false');
    });

    expect(analyzeRepositoryMock).toHaveBeenCalledWith("https://github.com/chalk/chalk");
    expect(createReactFlowGraphMock).toHaveBeenCalledWith(analysisResponse);
    expect(screen.getByTestId("state").textContent).toContain('"nodeCount":2');
    expect(screen.getByTestId("state").textContent).toContain('"cycleCount":1');
    expect(screen.getByTestId("state").textContent).toContain('"totalFiles":2');
  });

  it("shows a plain-language arranging status while computing graph layout", async () => {
    let resolveLayout!: (value: { nodes: Array<{ id: string }>; edges: unknown[] }) => void;
    const pendingLayout = new Promise<{ nodes: Array<{ id: string }>; edges: unknown[] }>((resolve) => {
      resolveLayout = resolve;
    });

    analyzeRepositoryMock.mockResolvedValue(analysisResponse);
    createReactFlowGraphMock.mockReturnValue(pendingLayout);

    render(<Home />);

    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/chalk/chalk" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    await waitFor(() => {
      expect(createReactFlowGraphMock).toHaveBeenCalledWith(analysisResponse);
    });

    expect(screen.getByTestId("status").textContent).toContain("Arranging your code map...");

    resolveLayout({
      nodes: [{ id: "src/a.ts" }, { id: "src/b.ts" }],
      edges: [{ id: "e1" }],
    });

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toContain("Ready");
    });
  });

  it("displays analysis errors and clears loading state", async () => {
    analyzeRepositoryMock.mockRejectedValue(new Error("Repository not found"));

    render(<Home />);

    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/example/missing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    expect(await screen.findByText("Repository not found")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("state").textContent).toContain('"analyzing":false');
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByText("Repository not found")).not.toBeInTheDocument();
  });
});

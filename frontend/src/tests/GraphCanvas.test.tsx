
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";

const { analyzeFileMock, originalNodes } = vi.hoisted(() => ({
  analyzeFileMock: vi.fn(),
  originalNodes: [] as Array<{
    id: string;
    position: { x: number; y: number };
    data: { label: string };
  }>,
}));

vi.mock("../lib/api", () => ({
  analyzeFile: analyzeFileMock,
}));

vi.mock("@xyflow/react", () => ({
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
  Controls: () => null,
  MarkerType: { ArrowClosed: "arrowclosed" },
  MiniMap: () => null,
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,

  ReactFlow: ({
    nodes,
    onNodeClick,
    children,
  }: {
    nodes: Array<{ id: string; data: Record<string, unknown> }>;
    onNodeClick: (event: unknown, node: unknown) => void;
    children: ReactNode;
  }) => (
    <div>
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          onClick={() => onNodeClick({}, node)}
        >
          {node.id}
        </button>
      ))}

      <button
        type="button"
        onClick={() => {
          const node = originalNodes.find(
            (item) => item.id === "src/App.tsx",
          );
          if (node) onNodeClick({}, node);
        }}
      >
        Select App test node
      </button>

      <button
        type="button"
        onClick={() => {
          const node = originalNodes.find(
            (item) => item.id === "src/utils.ts",
          );
          if (node) onNodeClick({}, node);
        }}
      >
        Select utils test node
      </button>

      {children}
    </div>
  ),

  Position: { Top: "top", Bottom: "bottom" },
  Handle: () => null,

  useReactFlow: () => ({
    setCenter: vi.fn(),
    getNode: (id: string) =>
      originalNodes.find((node) => node.id === id),
    fitView: vi.fn().mockResolvedValue(undefined),
    setViewport: vi.fn().mockResolvedValue(undefined),
  }),
}));

import GraphCanvas from "../components/GraphCanvas";
import type { FileAnalysisResponse } from "../lib/api";
import type { Edge, Node } from "@xyflow/react";

const testNodes: Node[] = [
  {
    id: "src/App.tsx",
    position: { x: 0, y: 0 },
    data: { label: "App.tsx" },
  },
  {
    id: "src/utils.ts",
    position: { x: 100, y: 100 },
    data: { label: "utils.ts" },
  },
];

originalNodes.push(
  ...testNodes.map((node) => ({
    id: node.id,
    position: node.position,
    data: { label: String(node.data.label ?? "") },
  })),
);

function makeAnalysis(file: string): FileAnalysisResponse {
  return {
    file,
    dependencies: { direct: [], transitive: [] },
    dependents: { direct: [], transitive: [] },
    impact: { affectedFiles: [] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("GraphCanvas file selection", () => {
  it("does not let an older request overwrite the latest file analysis", async () => {
    const appRequest = deferred<FileAnalysisResponse>();
    const utilsRequest = deferred<FileAnalysisResponse>();

    analyzeFileMock
      .mockImplementationOnce(() => appRequest.promise)
      .mockImplementationOnce(() => utilsRequest.promise);

    render(
      <GraphCanvas
        nodes={testNodes}
        edges={[] as Edge[]}
        analysisId="analysis-1"
        cycles={[]}
        stats={null}
        repositoryUrl="https://github.com/example/repo"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    // Start the first request for App.tsx.
    fireEvent.click(
      screen.getByRole("button", { name: "Select App test node" }),
    );

    // Start a newer request for utils.ts.
    fireEvent.click(
      screen.getByRole("button", { name: "Select utils test node" }),
    );

    await waitFor(() => {
      expect(analyzeFileMock).toHaveBeenCalledTimes(2);
    });

    // Resolve the latest request first with a unique dependency.
    utilsRequest.resolve({
      ...makeAnalysis("src/utils.ts"),
      dependencies: {
        direct: ["src/new-only.ts"],
        transitive: [],
      },
    });

    await waitFor(() => {
      expect(
        screen.getByTitle("Open src/new-only.ts"),
      ).toBeInTheDocument();
    });

    // Resolve the older, potentially stale request afterwards.
    appRequest.resolve({
      ...makeAnalysis("src/App.tsx"),
      dependencies: {
        direct: ["src/old-only.ts"],
        transitive: [],
      },
    });

    // The newer analysis must remain visible.
    await waitFor(() => {
      expect(
        screen.getByTitle("Open src/new-only.ts"),
      ).toBeInTheDocument();
    });

    expect(
      screen.queryByTitle("Open src/old-only.ts"),
    ).not.toBeInTheDocument();
  });

  it("keeps the project summary sidebar scrollable", () => {
    render(
      <GraphCanvas
        nodes={testNodes}
        edges={[] as Edge[]}
        analysisId="analysis-scroll"
        cycles={[]}
        stats={null}
        repositoryUrl="https://github.com/example/scroll"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    const sidebar = screen.getByTestId("graph-sidebar");
    expect(sidebar).toHaveTextContent("Project summary");
    expect(sidebar.className).toContain("overflow-y-auto");
    expect(sidebar.className).toContain("max-h-");
    expect(sidebar.className).toContain("nowheel");
  });

  it("shows isolated files when every file is isolated", () => {
    const isolatedNodes: Node[] = [
      {
        id: "src/standalone.ts",
        position: { x: 0, y: 0 },
        data: { label: "src/standalone.ts", isolated: true },
      },
      {
        id: "src/other.ts",
        position: { x: 100, y: 0 },
        data: { label: "src/other.ts", isolated: true },
      },
    ];

    render(
      <GraphCanvas
        nodes={isolatedNodes}
        edges={[] as Edge[]}
        analysisId="analysis-isolated"
        cycles={[]}
        stats={null}
        repositoryUrl="https://github.com/example/isolated"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    expect(screen.getByRole("button", { name: "src/standalone.ts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "src/other.ts" })).toBeInTheDocument();
  });

  it("hides isolated files when connected files exist and toggles them back in", () => {
    const mixedNodes: Node[] = [
      {
        id: "src/App.tsx",
        position: { x: 0, y: 0 },
        data: { label: "src/App.tsx", isolated: false },
      },
      {
        id: "src/standalone.ts",
        position: { x: 100, y: 0 },
        data: { label: "src/standalone.ts", isolated: true },
      },
    ];

    render(
      <GraphCanvas
        nodes={mixedNodes}
        edges={[] as Edge[]}
        analysisId="analysis-mixed"
        cycles={[]}
        stats={null}
        repositoryUrl="https://github.com/example/mixed"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    expect(screen.getByRole("button", { name: "src/App.tsx" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "src/standalone.ts" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(screen.getByRole("button", { name: "src/standalone.ts" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    expect(screen.queryByRole("button", { name: "src/standalone.ts" })).not.toBeInTheDocument();
  });

  it("selects and focuses a circular dependency group", () => {
    const cycleNodes: Node[] = [
      { id: "src/App.tsx", position: { x: 0, y: 0 }, data: { label: "src/App.tsx" } },
      { id: "src/utils.ts", position: { x: 100, y: 100 }, data: { label: "src/utils.ts" } },
      { id: "src/other.ts", position: { x: 200, y: 200 }, data: { label: "src/other.ts" } },
    ];

    render(
      <GraphCanvas
        nodes={cycleNodes}
        edges={[] as Edge[]}
        analysisId="analysis-cycle"
        cycles={[["src/App.tsx", "src/utils.ts"]]}
        stats={null}
        repositoryUrl="https://github.com/example/cycle"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    const selector = screen.getByLabelText("Select circular dependency group");
    fireEvent.change(selector, { target: { value: "0" } });

    expect(screen.getByRole("button", { name: "src/App.tsx" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "src/utils.ts" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "src/other.ts" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Showing cycle" }));
    expect(screen.getByRole("button", { name: "src/other.ts" })).toBeInTheDocument();
  });

  it("filters files by folder, file type, and loops, then clears the filters", () => {
    const filterNodes: Node[] = [
      { id: "src/ui/App.tsx", position: { x: 0, y: 0 }, data: { label: "App.tsx" } },
      { id: "src/ui/Button.tsx", position: { x: 100, y: 0 }, data: { label: "Button.tsx" } },
      { id: "lib/helper.ts", position: { x: 200, y: 0 }, data: { label: "helper.ts" } },
    ];
    const filterEdges: Edge[] = [
      { id: "e1", source: "src/ui/Button.tsx", target: "src/ui/App.tsx" },
      { id: "e2", source: "lib/helper.ts", target: "src/ui/App.tsx" },
    ];

    render(
      <GraphCanvas
        nodes={filterNodes}
        edges={filterEdges}
        analysisId="analysis-filters"
        cycles={[["src/ui/App.tsx", "lib/helper.ts"]]}
        stats={null}
        repositoryUrl="https://github.com/example/filters"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    expect(screen.getByText("Find files")).toBeInTheDocument();
    expect(screen.getByText("Showing 3 of 3 files.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Filter by folder"), {
      target: { value: "src/ui" },
    });
    expect(screen.getByRole("button", { name: "src/ui/App.tsx" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "src/ui/Button.tsx" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "lib/helper.ts" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show only loop files" }));
    expect(screen.getByRole("button", { name: "src/ui/App.tsx" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "src/ui/Button.tsx" })).not.toBeInTheDocument();
    expect(screen.getByText("Showing 1 of 3 files.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: "src/ui/Button.tsx" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "lib/helper.ts" })).toBeInTheDocument();
  });

  it("lists key files and selects one when clicked", async () => {
    analyzeFileMock.mockResolvedValue(makeAnalysis("src/ui/App.tsx"));

    const insightNodes: Node[] = [
      { id: "src/ui/App.tsx", position: { x: 0, y: 0 }, data: { label: "App.tsx" } },
      { id: "src/ui/Button.tsx", position: { x: 100, y: 0 }, data: { label: "Button.tsx" } },
    ];
    const insightEdges: Edge[] = [
      { id: "e1", source: "src/ui/Button.tsx", target: "src/ui/App.tsx" },
    ];

    render(
      <GraphCanvas
        nodes={insightNodes}
        edges={insightEdges}
        analysisId="analysis-insights"
        cycles={[]}
        stats={null}
        repositoryUrl="https://github.com/example/insights"
        setRepositoryUrl={vi.fn()}
        onAnalyze={vi.fn().mockResolvedValue(undefined)}
        analyzing={false}
      />,
    );

    expect(screen.getByText("Key files")).toBeInTheDocument();
    expect(screen.getByText("Most used by other files")).toBeInTheDocument();
    expect(screen.getByText("Big connectors (many links)")).toBeInTheDocument();

    const appEntry = screen.getAllByText("App.tsx")[0];
    expect(appEntry).toBeDefined();
    fireEvent.click(appEntry as HTMLElement);

    await waitFor(() => {
      expect(analyzeFileMock).toHaveBeenCalled();
      expect(analyzeFileMock.mock.calls[0]?.[0]).toBe("analysis-insights");
      expect(analyzeFileMock.mock.calls[0]?.[1]).toBe("src/ui/App.tsx");
    });
  });
});


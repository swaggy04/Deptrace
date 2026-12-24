"use client";

import { useRef, useState } from "react";
import { ReactFlowProvider, type Edge, type Node } from "@xyflow/react";

import GraphCanvas from "../components/GraphCanvas";
import { createReactFlowGraph } from "../lib/graph-adapter";
import { analyzeRepository, type AnalyzeResponse } from "../lib/api";

export default function Home() {
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [analysisId, setAnalysisId] = useState<string | null>(null);
  const [cycles, setCycles] = useState<string[][]>([]);

  const [stats, setStats] = useState<AnalyzeResponse["stats"] | null>(null);

  const [loading, setLoading] = useState(false);
  const [arrangingMap, setArrangingMap] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const analysisRunRef = useRef(0);

  const handleAnalyze = async () => {
    const url = repositoryUrl.trim();

    if (!url) {
      setError("Repository URL is required");
      return;
    }

    const runId = ++analysisRunRef.current;

    try {
      setLoading(true);
      setArrangingMap(false);
      setError(null);

      setNodes([]);
      setEdges([]);
      setAnalysisId(null);
      setCycles([]);
      setStats(null);

      const graphViewModel = await analyzeRepository(url);

      // Let the layout status paint before the layout work begins.
      setArrangingMap(true);
      await new Promise<void>((resolve) => {
        if (
          typeof window === "undefined" ||
          typeof window.requestAnimationFrame !== "function"
        ) {
          resolve();
          return;
        }
        window.requestAnimationFrame(() => resolve());
      });

      const graph = await createReactFlowGraph(graphViewModel);

      if (analysisRunRef.current !== runId) return;

      setNodes(graph.nodes);
      setEdges(graph.edges);
      setAnalysisId(graphViewModel.analysisId);
      setCycles(graphViewModel.cycles);
      setStats(graphViewModel.stats);
    } catch (error) {
      if (analysisRunRef.current !== runId) return;
      setError(error instanceof Error ? error.message : "Failed to analyze repository");
    } finally {
      if (analysisRunRef.current === runId) {
        setArrangingMap(false);
        setLoading(false);
      }
    }
  };

  return (
    <main className="h-screen w-full overflow-hidden bg-[#09090b]">
      {error && (
        <div className="absolute left-1/2 top-5 z-[100] flex max-w-md -translate-x-1/2 items-center gap-3 rounded-lg border border-zinc-600/60 bg-zinc-950/95 px-4 py-3 text-sm text-zinc-200 shadow-2xl backdrop-blur">
          <span>{error}</span>

          <button onClick={() => setError(null)} className="ml-2 text-zinc-500 transition hover:text-zinc-200" aria-label="Dismiss error">
            ×
          </button>
        </div>
      )}

      <ReactFlowProvider>
        <GraphCanvas
          nodes={nodes}
          edges={edges}
          analysisId={analysisId}
          cycles={cycles}
          stats={stats}
          repositoryUrl={repositoryUrl}
          setRepositoryUrl={setRepositoryUrl}
          onAnalyze={handleAnalyze}
          analyzing={loading}
          arrangingMap={arrangingMap}
        />
      </ReactFlowProvider>
    </main>
  );
}

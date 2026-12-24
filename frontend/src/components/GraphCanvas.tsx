"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  Panel,
  ReactFlow,
  getNodesBounds,
  getViewportForBounds,
  useReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import { graphlib, layout } from "@dagrejs/dagre";

import "@xyflow/react/dist/style.css";

import FileNode from "./FileNode";
import FileInspector from "./FileInspector";
import GraphGroupNode from "./GraphGroupNode";
import RoutedEdge, { type RoutePoint } from "./RoutedEdge";
import { analyzeFile, type FileAnalysisResponse } from "../lib/api";

interface GraphStats {
  totalFiles: number;
  parsedFiles: number;
  failedFiles: number;
  resolvedImports: number;
  resolvedInternalImports?: number;
  externalImports?: number;
  unresolvedImports: number;
  relativeImports: number;
  packageImports: number;
  builtinImports: number;
  unresolvedImportSpecifiers?: string[];
  unresolvedRelativeImportSpecifiers?: string[];
  repositoryUrl?: string;
  analysisId?: string;
  analyzedAt?: string;
  commitSha?: string | null;
  maxSourceFiles?: number;
  maxSourceSizeBytes?: number;
  analysisTimeoutMs?: number;
}

interface GraphCanvasProps {
  nodes: Node[];
  edges: Edge[];
  analysisId: string | null;
  cycles: string[][];
  stats: GraphStats | null;
  repositoryUrl: string;
  setRepositoryUrl: React.Dispatch<React.SetStateAction<string>>;
  onAnalyze: () => Promise<void>;
  analyzing: boolean;
  arrangingMap?: boolean;
}

// Above this many links, the continuous dash animation costs more than it
// adds. The dashed line style stays, so arrows are still easy to follow.
const ANIMATED_EDGE_LIMIT = 400;

interface FileNodeData extends Record<string, unknown> {
  kind?: "file" | "directory";
  label?: string;
  fileType?: string;
  fileIds?: string[];
  count?: number;
  selected?: boolean;
  highlighted?: boolean;
  dimmed?: boolean;
  isolated?: boolean;
  dependency?: boolean;
  dependent?: boolean;
  impact?: boolean;
  cycle?: boolean;
}

const nodeTypes = {
  file: FileNode,
  group: GraphGroupNode,
};

const edgeTypes = {
  routed: RoutedEdge,
};

const DIRECTORY_OVERVIEW_THRESHOLD = 60;

function readUrlState() {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return {
    file: params.get("file"),
    cycle: params.get("cycle"),
    view: params.get("view"),
    search: params.get("q"),
    showIsolated: params.get("isolated"),
  };
}

function writeUrlState(next: Record<string, string | null>) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(next)) {
    if (!value) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}



function getDirectoryGroup(filePath: string) {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);

  if (parts.length <= 1) {
    return "root";
  }

  return parts.slice(0, Math.min(parts.length - 1, 2)).join("/");
}

function buildSelfLoopRoute(centerX: number, centerY: number): RoutePoint[] {
  const top = centerY - 35;
  const bottom = centerY + 35;
  const right = centerX + 140;
  const loopOffset = 28;

  return [
    { x: centerX, y: bottom },
    { x: centerX, y: bottom + loopOffset },
    { x: right + loopOffset, y: bottom + loopOffset },
    { x: right + loopOffset, y: top - loopOffset },
    { x: centerX, y: top - loopOffset },
    { x: centerX, y: top },
  ];
}

function layoutFocusedGraph(nodes: Node[], edges: Edge[]) {
  const emptyRoutes = new Map<string, RoutePoint[]>();

  if (nodes.length <= 1) {
    const nodeById = new Map(nodes.map((node) => [node.id, node]));

    for (const edge of edges) {
      if (edge.source !== edge.target) continue;

      const node = nodeById.get(edge.source);

      if (node) {
        emptyRoutes.set(
          edge.id,
          buildSelfLoopRoute(
            node.position.x + 140,
            node.position.y + 35,
          ),
        );
      }
    }

    return { nodes, edgeRoutes: emptyRoutes };
  }

  const nodeIds = new Set(nodes.map((node) => node.id));
  const graph = new graphlib.Graph().setDefaultEdgeLabel(() => ({}));

  graph.setGraph({
    rankdir: "TB",
    nodesep: 72,
    ranksep: 120,
    marginx: 48,
    marginy: 48,
  });

  for (const node of nodes) {
    graph.setNode(node.id, {
      width: 280,
      height: 70,
    });
  }

  for (const edge of edges) {
    if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
      graph.setEdge(edge.source, edge.target);
    }
  }

  try {
    layout(graph);
  } catch {
    return { nodes, edgeRoutes: emptyRoutes };
  }

  const edgeRoutes = new Map<string, RoutePoint[]>();

  for (const edge of edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;

    if (edge.source === edge.target) {
      const position = graph.node(edge.source);

      if (position) {
        edgeRoutes.set(
          edge.id,
          buildSelfLoopRoute(position.x, position.y),
        );
      }

      continue;
    }

    const label = graph.edge(edge.source, edge.target) as
      | { points?: RoutePoint[] }
      | undefined;

    if (label?.points && label.points.length >= 2) {
      edgeRoutes.set(
        edge.id,
        label.points.map((point) => ({ x: point.x, y: point.y })),
      );
    }
  }

  const positionedNodes = nodes.map((node) => {
    const position = graph.node(node.id);

    if (!position) {
      return node;
    }

    return {
      ...node,
      position: {
        x: position.x - 140,
        y: position.y - 35,
      },
    };
  });

  return { nodes: positionedNodes, edgeRoutes };
}

function getFileType(filePath: string) {
  const ext = (filePath.split(".").pop() ?? "").toLowerCase();
  if (!ext || ext === filePath.toLowerCase()) return "other";
  return ext;
}

function getFileName(filePath: string) {
  return filePath.replace(/\\/g, "/").split("/").pop() ?? filePath;
}

export default function GraphCanvas({
  nodes,
  edges,
  analysisId,
  cycles,
  stats,
  repositoryUrl,
  setRepositoryUrl,
  onAnalyze,
  analyzing,
  arrangingMap = false,
}: GraphCanvasProps) {
  const [selectedNode, setSelectedNode] = useState<Node | null>(null);
  const [fileAnalysis, setFileAnalysis] = useState<FileAnalysisResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [showIsolated, setShowIsolated] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selectedCycleIndex, setSelectedCycleIndex] = useState<number | null>(
    null,
  );
  const [dismissedNoCycleNoticeFor, setDismissedNoCycleNoticeFor] = useState<
    string | null
  >(null);
  const [focusSelection, setFocusSelection] = useState(false);
  const [graphViewModeOverride, setGraphViewModeOverride] = useState<
    "files" | "directories" | null
  >(null);
  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(null);
  const [showUnresolvedPanel, setShowUnresolvedPanel] = useState(false);
  const [showStatsPanel, setShowStatsPanel] = useState(false);
  const [graphFilters, setGraphFilters] = useState<{
    analysisId: string | null;
    folder: string;
    type: string;
    loopsOnly: boolean;
  }>({ analysisId: null, folder: "all", type: "all", loopsOnly: false });
  const [showInsightsPanel, setShowInsightsPanel] = useState(true);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const initialUrlStateApplied = useRef(false);
  const displayedNodeIdsRef = useRef<string[]>([]);

  const fileRequestController = useRef<AbortController | null>(null);

  const { setCenter, getNode, setViewport } = useReactFlow();
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const displayedNodesRef = useRef<Node[]>([]);

  const graphViewMode =
    graphViewModeOverride ??
    (nodes.length > DIRECTORY_OVERVIEW_THRESHOLD ? "directories" : "files");
  const activeFilters = useMemo(
    () =>
      graphFilters.analysisId === analysisId
        ? graphFilters
        : { analysisId, folder: "all", type: "all", loopsOnly: false },
    [analysisId, graphFilters],
  );

  const folderFilter = activeFilters.folder;
  const typeFilter = activeFilters.type;
  const showOnlyLoops = activeFilters.loopsOnly;

  const updateGraphFilters = useCallback(
    (patch: { folder?: string; type?: string; loopsOnly?: boolean }) => {
      setGraphFilters((current) => {
        const base =
          current.analysisId === analysisId
            ? current
            : { analysisId, folder: "all", type: "all", loopsOnly: false };

        return {
          analysisId,
          folder: patch.folder ?? base.folder,
          type: patch.type ?? base.type,
          loopsOnly: patch.loopsOnly ?? base.loopsOnly,
        };
      });
    },
    [analysisId],
  );


  useEffect(() => {
    if (!analysisId || cycles.length > 0) {
      return;
    }

    const timer = window.setTimeout(() => {
      setDismissedNoCycleNoticeFor(analysisId);
    }, 4500);

    return () => window.clearTimeout(timer);
  }, [analysisId, cycles.length]);

  const activeCycleIndex =
    selectedCycleIndex !== null && selectedCycleIndex < cycles.length
      ? selectedCycleIndex
      : null;

  const selectedCycle =
    activeCycleIndex === null ? null : cycles[activeCycleIndex];

  const selectedCycleNodeIds = useMemo(
    () => new Set(selectedCycle ?? []),
    [selectedCycle],
  );

  // Counts

  const isolatedCount = useMemo(
    () =>
      nodes.filter((node) => {
        const data = node.data as FileNodeData | undefined;
        return data?.isolated === true;
      }).length,
    [nodes],
  );

  const connectedCount = nodes.length - isolatedCount;

  // When every file is isolated (no internal imports at all), the default
  // "Connected" view would otherwise render an empty canvas. Fall back to
  // showing all files so the repository is still inspectable.
  const hasNoConnectedNodes = nodes.length > 0 && connectedCount === 0;
  const effectiveShowIsolated = showIsolated || hasNoConnectedNodes;

  const nodeMetrics = useMemo(() => {
    const metrics = new Map<string, { incoming: number; outgoing: number; inCycle: boolean }>();
    const cycleIds = new Set(cycles.flat());

    for (const node of nodes) {
      metrics.set(node.id, { incoming: 0, outgoing: 0, inCycle: cycleIds.has(node.id) });
    }

    for (const edge of edges) {
      const source = metrics.get(edge.source);
      const target = metrics.get(edge.target);
      if (source) source.outgoing += 1;
      if (target) target.incoming += 1;
    }

    return metrics;
  }, [cycles, edges, nodes]);

  const folderOptions = useMemo(() => {
    const values = new Set<string>();
    for (const node of nodes) values.add(getDirectoryGroup(node.id));
    return ["all", ...Array.from(values).sort((a, b) => a.localeCompare(b))];
  }, [nodes]);

  const typeOptions = useMemo(() => {
    const values = new Set<string>();
    for (const node of nodes) {
      const label = String((node.data as FileNodeData | undefined)?.label ?? node.id);
      values.add(getFileType(label));
    }
    return ["all", ...Array.from(values).sort((a, b) => a.localeCompare(b))];
  }, [nodes]);

  const topUsedFiles = useMemo(() => {
    return [...nodes]
      .map((node) => ({ id: node.id, score: nodeMetrics.get(node.id)?.incoming ?? 0 }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, 5);
  }, [nodeMetrics, nodes]);

  const topConnectorFiles = useMemo(() => {
    return [...nodes]
      .map((node) => {
        const metric = nodeMetrics.get(node.id);
        return { id: node.id, score: (metric?.incoming ?? 0) + (metric?.outgoing ?? 0) };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, 5);
  }, [nodeMetrics, nodes]);

  const loopFiles = useMemo(() => {
    return [...nodes]
      .filter((node) => nodeMetrics.get(node.id)?.inCycle)
      .map((node) => node.id)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 8);
  }, [nodeMetrics, nodes]);

  const directoryGroups = useMemo(() => {
    const groups = new Map<string, string[]>();

    for (const node of nodes) {
      const group = getDirectoryGroup(node.id);
      const fileIds = groups.get(group) ?? [];
      fileIds.push(node.id);
      groups.set(group, fileIds);
    }

    return Array.from(groups.entries()).map(([label, fileIds], index) => ({
      id: `group:${label}`,
      label,
      fileIds,
      position: {
        x: (index % 4) * 360,
        y: Math.floor(index / 4) * 220,
      },
    }));
  }, [nodes]);

  const directoryGroupByFile = useMemo(() => {
    const result = new Map<string, string>();

    for (const group of directoryGroups) {
      for (const fileId of group.fileIds) {
        result.set(fileId, group.id);
      }
    }

    return result;
  }, [directoryGroups]);

  const directoryNodes = useMemo<Node[]>(
    () =>
      directoryGroups.map((group) => ({
        id: group.id,
        type: "group",
        position: group.position,
        data: {
          kind: "directory",
          label: group.label,
          count: group.fileIds.length,
          fileIds: group.fileIds,
        },
      })),
    [directoryGroups],
  );

  const directoryEdges = useMemo<Edge[]>(() => {
    const seen = new Set<string>();
    const result: Edge[] = [];

    for (const edge of edges) {
      const source = directoryGroupByFile.get(edge.source);
      const target = directoryGroupByFile.get(edge.target);

      if (!source || !target || source === target) {
        continue;
      }

      const key = `${source}->${target}`;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      result.push({
        id: `group-edge:${key}`,
        source,
        target,
      });
    }

    return result;
  }, [directoryGroupByFile, edges]);

  const directoryLayout = useMemo(
    () => layoutFocusedGraph(directoryNodes, directoryEdges),
    [directoryEdges, directoryNodes],
  );

  const positionedDirectoryNodes = directoryLayout.nodes;

  // Visible graph

  const visibleNodes = useMemo(() => {
    if (graphViewMode === "directories") {
      return positionedDirectoryNodes;
    }

    let result = effectiveShowIsolated
      ? nodes
      : nodes.filter((node) => {
          const data = node.data as FileNodeData | undefined;
          return data?.isolated !== true;
        });

    if (folderFilter !== "all") {
      result = result.filter((node) => getDirectoryGroup(node.id) === folderFilter);
    }

    if (typeFilter !== "all") {
      result = result.filter((node) => {
        const label = String((node.data as FileNodeData | undefined)?.label ?? node.id);
        return getFileType(label) === typeFilter;
      });
    }

    if (showOnlyLoops) {
      result = result.filter((node) => nodeMetrics.get(node.id)?.inCycle);
    }

    return result;
  }, [
    effectiveShowIsolated,
    folderFilter,
    graphViewMode,
    nodeMetrics,
    nodes,
    positionedDirectoryNodes,
    showOnlyLoops,
    typeFilter,
  ]);

  const visibleNodeIds = useMemo(
    () => new Set(visibleNodes.map((node) => node.id)),
    [visibleNodes],
  );

  const visibleEdges = useMemo(() => {
    if (graphViewMode === "directories") {
      return directoryEdges;
    }

    if (effectiveShowIsolated) {
      return edges;
    }

    return edges.filter(
      (edge) =>
        visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target),
    );
  }, [
    directoryEdges,
    edges,
    effectiveShowIsolated,
    graphViewMode,
    visibleNodeIds,
  ]);

  // Search

  const searchedNodeIds = useMemo(() => {
    const query = search.trim().toLowerCase();

    if (!query) {
      return new Set<string>();
    }

    const result = new Set<string>();

    for (const node of visibleNodes) {
      const data = node.data as FileNodeData;
      const label = String(data?.label ?? "");

      if (
        label.toLowerCase().includes(query) ||
        node.id.toLowerCase().includes(query)
      ) {
        result.add(node.id);
      }
    }

    return result;
  }, [search, visibleNodes]);

  const searchMatches = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return [];

    return visibleNodes.filter((node) => {
      const data = node.data as FileNodeData;
      const label = String(data?.label ?? "");

      return (
        label.toLowerCase().includes(query) ||
        node.id.toLowerCase().includes(query)
      );
    });
  }, [search, visibleNodes]);

  // Relationships

  const dependencyIds = useMemo(
    () => new Set(fileAnalysis?.dependencies.direct ?? []),
    [fileAnalysis],
  );

  const dependentIds = useMemo(
    () => new Set(fileAnalysis?.dependents.direct ?? []),
    [fileAnalysis],
  );

  const impactIds = useMemo(
    () => new Set(fileAnalysis?.impact.affectedFiles ?? []),
    [fileAnalysis],
  );

  const highlightedNodeIds = useMemo(() => {
    if (!selectedNode || !fileAnalysis) {
      return new Set<string>();
    }

    return new Set([
      selectedNode.id,
      ...fileAnalysis.dependencies.direct,
      ...fileAnalysis.dependents.direct,
    ]);
  }, [selectedNode, fileAnalysis]);

  const focusedNodeIds = useMemo(() => {
    if (!focusSelection) {
      return null;
    }

    if (focusedGroupId) {
      const group = directoryGroups.find(
        (entry) => entry.id === focusedGroupId,
      );
      return new Set(group?.fileIds ?? []);
    }

    if (selectedCycle) {
      return selectedCycleNodeIds;
    }

    if (selectedNode) {
      const ids = new Set<string>([selectedNode.id, ...highlightedNodeIds]);

      for (const edge of edges) {
        if (
          edge.source === selectedNode.id ||
          edge.target === selectedNode.id
        ) {
          ids.add(edge.source);
          ids.add(edge.target);
        }
      }

      return ids;
    }

    return null;
  }, [
    directoryGroups,
    focusedGroupId,
    focusSelection,
    selectedCycle,
    selectedCycleNodeIds,
    selectedNode,
    highlightedNodeIds,
    edges,
  ]);

  const renderedNodes = useMemo(() => {
    if (!focusedNodeIds) {
      return visibleNodes;
    }

    return visibleNodes.filter((node) => focusedNodeIds.has(node.id));
  }, [visibleNodes, focusedNodeIds]);

  const renderedNodeIds = useMemo(
    () => new Set(renderedNodes.map((node) => node.id)),
    [renderedNodes],
  );

  const renderedEdges = useMemo(
    () =>
      visibleEdges.filter(
        (edge) =>
          renderedNodeIds.has(edge.source) && renderedNodeIds.has(edge.target),
      ),
    [visibleEdges, renderedNodeIds],
  );

  const focusedLayout = useMemo(() => {
    if (!focusSelection && !selectedCycle && !focusedGroupId) {
      return null;
    }

    return layoutFocusedGraph(renderedNodes, renderedEdges);
  }, [
    focusSelection,
    focusedGroupId,
    renderedEdges,
    renderedNodes,
    selectedCycle,
  ]);

  const positionedNodes = focusedLayout ? focusedLayout.nodes : renderedNodes;

  const routedEdges = useMemo(() => {
    const activeRoutes =
      graphViewMode === "directories"
        ? directoryLayout.edgeRoutes
        : focusedLayout?.edgeRoutes;

    return renderedEdges.map((edge) => {
      if (activeRoutes) {
        const routePoints = activeRoutes.get(edge.id);

        return {
          ...edge,
          type: "routed",
          data: {
            ...edge.data,
            routePoints:
              routePoints && routePoints.length >= 2
                ? routePoints
                : undefined,
          },
        };
      }

      const routePoints = (edge.data as { routePoints?: RoutePoint[] } | undefined)
        ?.routePoints;

      if (!routePoints || routePoints.length < 2) {
        return edge;
      }

      return {
        ...edge,
        type: "routed",
        data: {
          ...edge.data,
          routePoints,
        },
      };
    });
  }, [
    directoryLayout.edgeRoutes,
    focusedLayout?.edgeRoutes,
    graphViewMode,
    renderedEdges,
  ]);

  // Display nodes

  const displayNodes = useMemo(
    () =>
      positionedNodes.map((node) => {
        const isSelected = node.id === selectedNode?.id;
        const isRelationshipNode = highlightedNodeIds.has(node.id);
        const isSearchMatch = searchedNodeIds.has(node.id);
        const isCycleNode = selectedCycleNodeIds.has(node.id);
        const isDependency = dependencyIds.has(node.id);
        const isDependent = dependentIds.has(node.id);
        const isImpact = impactIds.has(node.id);

        const hasSearch = search.trim().length > 0;
        const hasCycle = selectedCycle !== null;

        let opacity = 1;

        if (hasSearch) {
          opacity = isSearchMatch ? 1 : 0.18;
        }

        if (selectedNode && fileAnalysis) {
          opacity = isRelationshipNode ? 1 : 0.08;
        }

        if (hasSearch && selectedNode && fileAnalysis) {
          opacity = isSearchMatch && isRelationshipNode ? 1 : 0.08;
        }

        if (hasCycle) {
          opacity = isCycleNode ? 1 : 0.14;
        }

        return {
          ...node,
          data: {
            ...node.data,
            selected: isSelected,
            highlighted: isRelationshipNode || isSearchMatch || isCycleNode,
            dimmed: opacity < 1,
            dependency: isDependency,
            dependent: isDependent,
            impact: isImpact,
            cycle: isCycleNode,
          },
          style: {
            ...node.style,
            opacity,
            zIndex:
              isSelected || isRelationshipNode || isSearchMatch || isCycleNode
                ? 20
                : 1,
          },
        };
      }),
    [
      positionedNodes,
      selectedNode,
      fileAnalysis,
      highlightedNodeIds,
      searchedNodeIds,
      search,
      selectedCycle,
      selectedCycleNodeIds,
      dependencyIds,
      dependentIds,
      impactIds,
    ],
  );

  useEffect(() => {
    displayedNodesRef.current = displayNodes;
    displayedNodeIdsRef.current = displayNodes
      .filter((node) => (node.data as FileNodeData | undefined)?.kind !== "directory")
      .map((node) => node.id);
  }, [displayNodes]);

  // Display edges

  const animateEdges = routedEdges.length <= ANIMATED_EDGE_LIMIT;

  const displayEdges = useMemo(
    () =>
      routedEdges.map((edge) => {
        if (selectedCycle) {
          const isCycleEdge =
            selectedCycleNodeIds.has(edge.source) &&
            selectedCycleNodeIds.has(edge.target);

          return {
            ...edge,
            animated: animateEdges,
            style: {
              ...edge.style,
              stroke: isCycleEdge ? "#ffffff" : "#27272a",
              strokeWidth: isCycleEdge ? 2.5 : 0.8,
              opacity: isCycleEdge ? 1 : 0.12,
              strokeDasharray: isCycleEdge ? "7 5" : "5 6",
            },
            markerEnd: isCycleEdge
              ? { type: MarkerType.ArrowClosed, color: "#ffffff" }
              : undefined,
          };
        }

        if (!selectedNode || !fileAnalysis) {
          return {
            ...edge,
            animated: animateEdges,
            style: {
              ...edge.style,
              stroke: "#52525b",
              strokeWidth: 1,
              opacity: 0.45,
              strokeDasharray: "5 6",
            },
            markerEnd: {
              type: MarkerType.ArrowClosed,
              color: "#52525b",
            },
          };
        }

        const isDependency =
          edge.source === selectedNode.id && dependencyIds.has(edge.target);

        const isDependent =
          edge.target === selectedNode.id && dependentIds.has(edge.source);

        if (isDependency || isDependent) {
          return {
            ...edge,
            animated: animateEdges,
            style: {
              ...edge.style,
              stroke: isDependency ? "#ffffff" : "#d4d4d8",
              strokeWidth: 2.6,
              opacity: 1,
              strokeDasharray: "7 5",
            },
            markerEnd: {
              type: MarkerType.ArrowClosed,
              color: isDependency ? "#ffffff" : "#d4d4d8",
            },
          };
        }

        return {
          ...edge,
          animated: animateEdges,
          style: {
            ...edge.style,
            stroke: "#27272a",
            strokeWidth: 0.8,
            opacity: 0.12,
            strokeDasharray: "4 7",
          },
          markerEnd: undefined,
        };
      }),
    [
      animateEdges,
      routedEdges,
      selectedCycle,
      selectedCycleNodeIds,
      selectedNode,
      fileAnalysis,
      dependencyIds,
      dependentIds,
    ],
  );

  // The summary sidebar and top bars float over the canvas. Fit the graph
  // into the clear area beside them so leftmost boxes stay visible/clickable.
  const fitGraphToView = useCallback(
    (nodes: Node[], animated = false) => {
      const container = canvasContainerRef.current;
      const width = container?.clientWidth ?? 0;
      const height = container?.clientHeight ?? 0;

      if (nodes.length === 0 || width === 0 || height === 0) {
        return;
      }

      const leftInset = Math.min(336, width * 0.35);
      const topInset = Math.min(140, height * 0.2);
      const rightInset = 40;
      const bottomInset = 72;
      const usableWidth = Math.max(160, width - leftInset - rightInset);
      const usableHeight = Math.max(160, height - topInset - bottomInset);

      const bounds = getNodesBounds(nodes);
      const view = getViewportForBounds(bounds, usableWidth, usableHeight, 0.08, 1.05, 0.06);

      void setViewport(
        {
          x: view.x + leftInset,
          y: view.y + topInset,
          zoom: view.zoom,
        },
        { duration: animated ? 300 : 0 },
      );
    },
    [setViewport],
  );

  useEffect(() => {
    if (displayNodes.length === 0) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      fitGraphToView(displayedNodesRef.current, true);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    displayNodes.length,
    fitGraphToView,
    effectiveShowIsolated,
    focusedGroupId,
    graphViewMode,
  ]);

  // Select file

  const selectFile = useCallback(
    async (filePath: string) => {
      if (!analysisId) {
        return;
      }

      setAnalysisError(null);
      setFileAnalysis(null);
      setSelectedCycleIndex(null);
      setGraphViewModeOverride("files");
      setFocusedGroupId(null);
      setFocusSelection(true);

      if (
        activeFilters.folder !== "all" ||
        activeFilters.type !== "all" ||
        activeFilters.loopsOnly
      ) {
        const matchesFolder =
          activeFilters.folder === "all" ||
          getDirectoryGroup(filePath) === activeFilters.folder;
        const matchesType =
          activeFilters.type === "all" ||
          getFileType(getFileName(filePath)) === activeFilters.type;
        const matchesLoop =
          !activeFilters.loopsOnly ||
          nodeMetrics.get(filePath)?.inCycle === true;

        if (!matchesFolder || !matchesType || !matchesLoop) {
          updateGraphFilters({ folder: "all", type: "all", loopsOnly: false });
        }
      }

      const targetNode = getNode(filePath);

      if (targetNode) {
        setSelectedNode(targetNode);

        setCenter(
          targetNode.position.x + (targetNode.measured?.width ?? 280) / 2,
          targetNode.position.y + (targetNode.measured?.height ?? 70) / 2,
          {
            zoom: 1.25,
            duration: 450,
          },
        );
      } else {
        setSelectedNode({
          id: filePath,
          position: { x: 0, y: 0 },
          data: {
            label: getFileName(filePath),
          },
        });
      }

      // Cancel the previous request and register this one as current.
      fileRequestController.current?.abort();

      const requestController = new AbortController();
      fileRequestController.current = requestController;

      setLoading(true);

      try {
        const data: FileAnalysisResponse = await analyzeFile(
          analysisId,
          filePath,
          requestController.signal,
        );

        // Only the latest request may update the analysis.
        if (fileRequestController.current === requestController) {
          setFileAnalysis(data);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }

        // Ignore errors from requests that are no longer current.
        if (fileRequestController.current === requestController) {
          console.error("File analysis failed:", error);

          setAnalysisError(
            error instanceof Error ? error.message : "Failed to analyze file",
          );
        }
      } finally {
        // Only the latest request may clear the loading state.
        if (fileRequestController.current === requestController) {
          fileRequestController.current = null;
          setLoading(false);
        }
      }
    },
    [
      activeFilters,
      analysisId,
      getNode,
      nodeMetrics,
      setCenter,
      updateGraphFilters,
    ],
  );

  const selectCycle = useCallback(
    (index: number) => {
      const cycle = cycles[index];

      if (!cycle) {
        return;
      }

      setSelectedCycleIndex(index);
      setSelectedNode(null);
      setFileAnalysis(null);
      setAnalysisError(null);
      setGraphViewModeOverride("files");
      setFocusedGroupId(null);
      setFocusSelection(true);

      fileRequestController.current?.abort();
      fileRequestController.current = null;

      setLoading(false);

      const cycleNodes = cycle
        .map((filePath) => nodes.find((node) => node.id === filePath))
        .filter((node): node is Node => Boolean(node));

      if (cycleNodes.length === 0) {
        return;
      }

      const center = cycleNodes.reduce(
        (result, node) => ({
          x: result.x + node.position.x + (node.measured?.width ?? 240) / 2,
          y: result.y + node.position.y + (node.measured?.height ?? 70) / 2,
        }),
        { x: 0, y: 0 },
      );

      setCenter(center.x / cycleNodes.length, center.y / cycleNodes.length, {
        zoom: 1,
        duration: 450,
      });
    },
    [cycles, nodes, setCenter],
  );

  // Node click

  const handleNodeClick = useCallback(
    async (_event: React.MouseEvent, node: Node) => {
      const data = node.data as FileNodeData;

      if (data.kind === "directory") {
        // Invalidate any file request before switching views.
        fileRequestController.current?.abort();
        fileRequestController.current = null;

        setLoading(false);
        setGraphViewModeOverride("files");
        setFocusedGroupId(node.id);
        setShowIsolated(true);
        setSelectedNode(null);
        setFileAnalysis(null);
        setSelectedCycleIndex(null);
        setAnalysisError(null);
        setFocusSelection(true);
        return;
      }

      await selectFile(node.id);
    },
    [selectFile],
  );

  // Search enter

  const handleSearchKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") {
        return;
      }

      const query = search.trim().toLowerCase();

      if (!query) {
        return;
      }

      const firstMatch = visibleNodes.find((node) => {
        const data = node.data as FileNodeData;
        const label = String(data?.label ?? "");

        return (
          label.toLowerCase().includes(query) ||
          node.id.toLowerCase().includes(query)
        );
      });

      if (firstMatch) {
        const data = firstMatch.data as FileNodeData;

        if (data.kind === "directory") {
          fileRequestController.current?.abort();
          fileRequestController.current = null;

          setLoading(false);
          setGraphViewModeOverride("files");
          setFocusedGroupId(firstMatch.id);
          setShowIsolated(true);
          setFocusSelection(true);
          setSelectedNode(null);
          setFileAnalysis(null);
          setAnalysisError(null);
        } else {
          void selectFile(firstMatch.id);
        }
      }
    },
    [search, visibleNodes, selectFile],
  );

  // Pane click

  const handlePaneClick = useCallback(() => {
    fileRequestController.current?.abort();
    fileRequestController.current = null;

    setSelectedNode(null);
    setFileAnalysis(null);
    setAnalysisError(null);
    setSelectedCycleIndex(null);
    setFocusedGroupId(null);
    setGraphViewModeOverride(null);
    setLoading(false);
  }, []);

  // Analyze

  const handleAnalyze = useCallback(() => {
    if (analyzing) {
      return;
    }

    // Invalidate any outstanding file-analysis request.
    fileRequestController.current?.abort();
    fileRequestController.current = null;

    setLoading(false);
    setFocusSelection(false);
    setSelectedNode(null);
    setFileAnalysis(null);
    setAnalysisError(null);
    setSelectedCycleIndex(null);
    setFocusedGroupId(null);
    setGraphViewModeOverride(null);

    return onAnalyze();
  }, [analyzing, onAnalyze]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isTypingTarget =
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        target?.isContentEditable;

      if (event.key === "/" && !isTypingTarget) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key === "Escape") {
        if (search.trim()) {
          setSearch("");
          return;
        }
        handlePaneClick();
        return;
      }

      if (!isTypingTarget && (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowUp")) {
        const ids = displayedNodeIdsRef.current;
        if (ids.length === 0) return;
        event.preventDefault();
        const currentIndex = selectedNode ? ids.indexOf(selectedNode.id) : -1;
        const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + ids.length) % ids.length;
        const nextId = ids[nextIndex];
        if (nextId) void selectFile(nextId);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handlePaneClick, search, selectFile, selectedNode]);

  useEffect(() => {
    if (!analysisId) {
      initialUrlStateApplied.current = false;
      return;
    }
    if (initialUrlStateApplied.current || nodes.length === 0) return;

    const state = readUrlState();
    if (!state) return;

    /* eslint-disable react-hooks/set-state-in-effect -- URL view state is restored once graph data is ready */
    if (state.search) setSearch(state.search);
    if (state.view === "files" || state.view === "directories") {
      setGraphViewModeOverride(state.view);
    }

    if (state.showIsolated === "1") setShowIsolated(true);
    if (state.showIsolated === "0") setShowIsolated(false);
    /* eslint-enable react-hooks/set-state-in-effect */

    if (state.cycle) {
      const index = Number(state.cycle);
      if (Number.isInteger(index) && index >= 0 && index < cycles.length) {
        selectCycle(index);
      }
    } else if (state.file) {
      const node = nodes.find((entry) => entry.id === state.file);
      if (node) {
        void selectFile(state.file);
      }
    }

    initialUrlStateApplied.current = true;
  }, [analysisId, cycles, nodes, selectCycle, selectFile]);

  useEffect(() => {
    if (!analysisId) return;
    writeUrlState({
      file: selectedNode?.id ?? null,
      cycle: activeCycleIndex !== null ? String(activeCycleIndex) : null,
      view: graphViewModeOverride,
      q: search.trim() ? search : null,
      isolated: showIsolated ? "1" : null,
    });
  }, [activeCycleIndex, analysisId, graphViewModeOverride, search, selectedNode?.id, showIsolated]);



  const unresolvedSpecs = stats?.unresolvedRelativeImportSpecifiers?.length
    ? stats.unresolvedRelativeImportSpecifiers
    : stats?.unresolvedImportSpecifiers ?? [];

  return (
    <div ref={canvasContainerRef} className="relative h-full w-full overflow-hidden bg-[#09090b]">
      {nodes.length === 0 && !analyzing && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-6">
          <div className="max-w-lg text-center">
            <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-zinc-800 bg-[#111114] text-lg font-semibold text-zinc-300 shadow-2xl">
              D
            </div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-600">
              Simple code map
            </p>
            <h1 className="mt-3 text-2xl font-semibold tracking-tight text-zinc-200">
              Understand a project at a glance.
            </h1>
            <p className="mt-3 text-sm leading-6 text-zinc-500">
              Paste a public GitHub project link above. We’ll show each file as a box
              and draw arrows to show which files use other files.
            </p>
            <div className="mt-5 grid gap-2 text-left text-xs text-zinc-400 sm:grid-cols-3">
              <div className="rounded-xl border border-zinc-800 bg-[#111114]/80 px-3 py-2">
                <div className="font-medium text-zinc-200">1. Add a link</div>
                <div className="mt-1 text-[11px] text-zinc-500">Use any public GitHub repository.</div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-[#111114]/80 px-3 py-2">
                <div className="font-medium text-zinc-200">2. See the map</div>
                <div className="mt-1 text-[11px] text-zinc-500">Boxes are files. Arrows mean “uses”.</div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-[#111114]/80 px-3 py-2">
                <div className="font-medium text-zinc-200">3. Click a file</div>
                <div className="mt-1 text-[11px] text-zinc-500">See what it uses and what uses it.</div>
              </div>
            </div>
            <div className="mt-4 inline-flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/60 px-3 py-1 text-xs text-zinc-400">
              <span className="h-1.5 w-1.5 rounded-full bg-zinc-500" />
              Supports repositories up to 300 source files
            </div>
          </div>
        </div>
      )}

      <ReactFlow
        nodes={displayNodes}
        edges={displayEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onlyRenderVisibleElements
        minZoom={0.04}
        maxZoom={2}
        nodesConnectable={false}
        nodesFocusable
        edgesFocusable={false}
        onNodeClick={handleNodeClick}
        onPaneClick={handlePaneClick}
        defaultEdgeOptions={{
          type: "smoothstep",
        }}
        proOptions={{
          hideAttribution: false,
        }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={28}
          size={1}
          color="#242428"
        />

        {/* Top bar */}
        <Panel position="top-center">
          <div
            className="
              flex items-center gap-2 rounded-2xl
              border border-zinc-800/80 bg-[#111114]/95 p-1.5
              shadow-xl backdrop-blur-xl
            "
          >
            <div className="hidden items-center gap-2 px-3 sm:flex">
              <div
                className="
                  flex h-7 w-7 items-center justify-center rounded-lg
                  border border-zinc-700 bg-zinc-900
                  text-xs font-semibold text-zinc-200
                "
              >
                D
              </div>
              <span className="text-sm font-semibold text-zinc-200">
                Deptrace{" "}
              </span>
            </div>

            <div className="h-5 w-px bg-zinc-800" />

            {/* Search */}
            <div
              className="
                relative flex w-[min(28vw,320px)] items-center gap-2
                rounded-xl border border-zinc-800 bg-[#09090b] px-3
              "
            >
              <span className="text-zinc-600">⌕</span>

              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder={
                  graphViewMode === "directories"
                    ? "Find a folder... (/)"
                    : "Find a file... (/)"
                }
                className="
                  h-9 min-w-0 flex-1 bg-transparent text-xs text-zinc-200
                  outline-none placeholder:text-zinc-600
                "
              />

              {search.trim() && (
                <div
                  className="
                    absolute left-0 top-full z-50 mt-2 w-full overflow-hidden
                    rounded-xl border border-zinc-800 bg-[#111114] shadow-2xl
                  "
                >
                  {searchMatches.length === 0 ? (
                    <div className="px-3 py-4 text-xs text-zinc-600">
                      No matches found
                    </div>
                  ) : (
                    searchMatches
                      .slice(0, 8)
                      .map((node) => {
                        const data = node.data as FileNodeData;

                        return (
                          <button
                            key={node.id}
                            type="button"
                            onClick={() => {
                              setSearch("");

                              if (data.kind === "directory") {
                                fileRequestController.current?.abort();
                                fileRequestController.current = null;

                                setLoading(false);
                                setGraphViewModeOverride("files");
                                setFocusedGroupId(node.id);
                                setShowIsolated(true);
                                setFocusSelection(true);
                                setSelectedNode(null);
                                setFileAnalysis(null);
                                setAnalysisError(null);
                              } else {
                                void selectFile(node.id);
                              }
                            }}
                            className="
                              block w-full border-b border-zinc-800/60
                              px-3 py-2.5 text-left last:border-0
                              hover:bg-zinc-900
                            "
                          >
                            <div className="truncate text-xs text-zinc-300">
                              {String(data.label ?? node.id)}
                            </div>
                            <div className="mt-0.5 truncate text-[10px] text-zinc-600">
                              {node.id}
                            </div>
                          </button>
                        );
                      })
                  )}
                </div>
              )}

              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="text-xs text-zinc-600 hover:text-zinc-300"
                >
                  ×
                </button>
              )}
            </div>

            {/* Repository */}
            <div
              className="
                flex w-[min(35vw,420px)] items-center gap-2 rounded-xl
                border border-zinc-800 bg-[#09090b] px-3
              "
            >
              <input
                type="text"
                value={repositoryUrl}
                onChange={(event) => setRepositoryUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !analyzing) {
                    void handleAnalyze();
                  }
                }}
                placeholder="https://github.com/owner/repository (max 300 files)"
                disabled={analyzing}
                className="
                  h-9 min-w-0 flex-1 bg-transparent text-xs text-zinc-200
                  outline-none placeholder:text-zinc-600
                  disabled:opacity-50
                "
              />
            </div>

            {/* Analyze */}
            <button
              type="button"
              onClick={() => void handleAnalyze()}
              disabled={analyzing}
              className="
                h-9 rounded-xl bg-zinc-100 px-4 text-xs font-semibold
                text-zinc-950 transition hover:bg-white
                disabled:cursor-not-allowed disabled:opacity-50
              "
            >
              {analyzing ? "Analyzing..." : "Analyze"}
            </button>

            {nodes.length > 0 && !analyzing && (
              <div className="hidden items-center gap-1.5 px-2 text-[10px] text-zinc-500 lg:flex">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                <span>{stats?.totalFiles ?? nodes.length} files mapped</span>
              </div>
            )}
          </div>
        </Panel>

        {analyzing && (
          <Panel position="top-center" style={{ marginTop: "78px" }}>
            <div className="flex items-center gap-3 rounded-xl border border-zinc-700/60 bg-[#151517]/95 px-4 py-3 text-xs text-zinc-300 shadow-2xl backdrop-blur-xl">
              <span className="h-2 w-2 animate-pulse rounded-full bg-zinc-200 shadow-[0_0_12px_rgba(255,255,255,0.35)]" />
              <div>
                <div className="font-medium text-zinc-200">
                  {arrangingMap
                    ? "Arranging your code map..."
                    : "Building your code map..."}
                </div>
                <div className="mt-0.5 text-[10px] text-zinc-500">
                  {arrangingMap
                    ? "Placing the boxes and drawing the arrows. Big projects can take a moment."
                    : "Downloading the project and reading how files connect."}
                </div>
              </div>
            </div>
          </Panel>
        )}

        {nodes.length > 0 &&
          cycles.length === 0 &&
          analysisId &&
          dismissedNoCycleNoticeFor !== analysisId && (
            <Panel position="top-center" style={{ marginTop: "74px" }}>
              <div className="flex items-center gap-3 rounded-xl border border-zinc-700/60 bg-[#151517]/95 px-4 py-3 shadow-2xl backdrop-blur-xl">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-zinc-300/10 text-sm text-zinc-200">
                  ✓
                </span>
                <div>
                  <div className="text-xs font-medium text-zinc-200">
                    No loop problems found
                  </div>
                  <div className="mt-0.5 text-[10px] text-zinc-500">
                    No files are stuck depending on each other in a circle.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDismissedNoCycleNoticeFor(analysisId)}
                  className="ml-2 text-zinc-600 transition hover:text-zinc-300"
                  aria-label="Dismiss cycle status"
                >
                  ×
                </button>
              </div>
            </Panel>
          )}

        {/* Stats */}
        {nodes.length > 0 && (
          <Panel position="top-left" style={{ marginTop: "76px" }}>
            <div
              data-testid="graph-sidebar"
              className="
                nowheel nodrag grapix-inspector-scroll
                max-h-[calc(100vh-116px)] w-[304px] max-w-[calc(100vw-32px)]
                space-y-2 overflow-y-auto overflow-x-hidden rounded-lg pr-2
              "
            >
              <div className="px-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                Project summary
              </div>

              <div
                className="
                  grid grid-cols-4 gap-1 rounded-xl
                  border border-zinc-800/80 bg-[#111114]/95 p-1
                  shadow-lg backdrop-blur-xl
                "
              >
                <Stat label="Files" value={stats?.totalFiles ?? nodes.length} />
                <Stat label="Linked" value={connectedCount} />
                <Stat label="Alone" value={isolatedCount} />
                <Stat label="Loops" value={cycles.length} />
              </div>

              {stats && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-zinc-800/80 bg-[#111114]/80 px-3 py-2 text-[10px] text-zinc-500 shadow-lg backdrop-blur-xl">
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-300 shadow-[0_0_8px_rgba(255,255,255,0.5)]" />
                  <span>{stats.parsedFiles.toLocaleString()} files read</span>
                  <span className="text-zinc-700">·</span>
                  <span>{(stats.resolvedInternalImports ?? stats.resolvedImports).toLocaleString()} file links found</span>
                  {stats.failedFiles > 0 && (
                    <span className="text-zinc-300">
                      {stats.failedFiles.toLocaleString()} failed
                    </span>
                  )}
                  {stats.unresolvedImports > 0 && (
                    <span className="text-zinc-300">
                      {stats.unresolvedImports.toLocaleString()} unresolved
                    </span>
                  )}
                </div>
              )}

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-3 shadow-lg backdrop-blur-xl">
                <div className="mb-2 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">
                  How to read this map
                </div>
                <div className="space-y-1.5 text-[10px] text-zinc-400">
                  <div><span className="text-zinc-200">Box</span> = a file (or a folder in Overview).</div>
                  <div><span className="text-zinc-200">Arrow</span> = one file uses/imports another.</div>
                  <div><span className="text-zinc-200">Click a box</span> to see details on the right.</div>
                  <div><span className="text-zinc-200">Loops</span> = files depending on each other in a circle.</div>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-2 shadow-lg backdrop-blur-xl">
                <div className="mb-1.5 px-1 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">
                  View
                </div>

                <div className="grid grid-cols-2 gap-1">
                  <ViewButton
                    active={graphViewMode === "directories"}
                    onClick={() => {
                      fileRequestController.current?.abort();
                      fileRequestController.current = null;
                      setLoading(false);
                      setGraphViewModeOverride("directories");
                      setFocusedGroupId(null);
                      setSelectedNode(null);
                      setFileAnalysis(null);
                      setAnalysisError(null);
                      setFocusSelection(false);
                    }}
                  >
                    Overview
                  </ViewButton>

                  <ViewButton
                    active={graphViewMode === "files"}
                    onClick={() => {
                      setGraphViewModeOverride("files");
                      setFocusedGroupId(null);
                      setFocusSelection(false);
                    }}
                  >
                    Files
                  </ViewButton>
                </div>

                {graphViewMode === "files" && (
                  <div className="mt-1 grid grid-cols-2 gap-1 border-t border-zinc-800/70 pt-1">
                    <ViewButton
                      active={!effectiveShowIsolated}
                      onClick={() => setShowIsolated(false)}
                    >
                      Connected
                    </ViewButton>
                    <ViewButton
                      active={effectiveShowIsolated}
                      onClick={() => setShowIsolated(true)}
                    >
                      All files
                    </ViewButton>
                  </div>
                )}

                {focusedGroupId && (
                  <div className="mt-2 flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1.5 text-[10px] text-zinc-500">
                    <span className="truncate">Looking inside one folder</span>
                    <button
                      type="button"
                      className="ml-2 shrink-0 text-zinc-300 hover:text-white"
                      onClick={() => {
                        setFocusedGroupId(null);
                        setFocusSelection(false);
                      }}
                    >
                      Clear
                    </button>
                  </div>
                )}

                {selectedNode && fileAnalysis && (
                  <button
                    type="button"
                    aria-pressed={focusSelection}
                    onClick={() => setFocusSelection((current) => !current)}
                    className={`mt-1.5 w-full rounded-lg px-2 py-1.5 text-[10px] font-medium transition ${
                      focusSelection
                        ? "bg-zinc-200/10 text-zinc-100"
                        : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
                    }`}
                  >
                    {focusSelection ? "Showing only selected file" : "Focus on selected file"}
                  </button>
                )}
              </div>

              {graphViewMode === "files" && (
                <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-2 shadow-lg backdrop-blur-xl">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">Find files</div>
                  {(folderFilter !== "all" || typeFilter !== "all" || showOnlyLoops) && (
                    <button type="button" onClick={() => updateGraphFilters({ folder: "all", type: "all", loopsOnly: false })} className="text-[9px] text-zinc-400 hover:text-zinc-200">Clear</button>
                  )}
                </div>
                <div className="space-y-1.5">
                  <select value={folderFilter} onChange={(e) => updateGraphFilters({ folder: e.target.value })} aria-label="Filter by folder" className="h-8 w-full rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2 text-[10px] text-zinc-300 outline-none">
                    <option value="all">All folders</option>
                    {folderOptions.filter((v) => v !== "all").map((folder) => <option key={folder} value={folder}>{folder}</option>)}
                  </select>
                  <select value={typeFilter} onChange={(e) => updateGraphFilters({ type: e.target.value })} aria-label="Filter by file type" className="h-8 w-full rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2 text-[10px] text-zinc-300 outline-none">
                    <option value="all">All file types</option>
                    {typeOptions.filter((v) => v !== "all").map((type) => <option key={type} value={type}>.{type}</option>)}
                  </select>
                  <button type="button" onClick={() => updateGraphFilters({ loopsOnly: !showOnlyLoops })} className={`w-full rounded-lg border px-2 py-1.5 text-[10px] transition ${showOnlyLoops ? "border-zinc-500 bg-zinc-200/10 text-zinc-100" : "border-zinc-800 bg-[#0c0c0f] text-zinc-400 hover:text-zinc-200"}`}>
                    {showOnlyLoops ? "Showing loop files only" : "Show only loop files"}
                  </button>
                </div>
                  <div className="mt-2 px-1 text-[10px] text-zinc-600">Showing {visibleNodes.length} of {nodes.length} files.</div>
                </div>
              )}

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-2 shadow-lg backdrop-blur-xl">
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">Key files</div>
                  <button type="button" onClick={() => setShowInsightsPanel((v) => !v)} className="text-[9px] text-zinc-400 hover:text-zinc-200">{showInsightsPanel ? "Hide" : "Show"}</button>
                </div>
                {showInsightsPanel && (
                  <div className="space-y-2 text-[10px]">
                    <div>
                      <div className="mb-1 px-1 text-zinc-500">Most used by other files</div>
                      {topUsedFiles.length === 0 ? <div className="px-1 text-zinc-700">No linked files yet.</div> : topUsedFiles.map((item) => (
                        <button key={item.id} type="button" onClick={() => { setGraphViewModeOverride("files"); void selectFile(item.id); }} className="flex w-full items-center justify-between rounded-md px-1 py-1 text-left text-zinc-300 hover:bg-zinc-900/70">
                          <span className="truncate pr-2">{getFileName(item.id)}</span>
                          <span className="shrink-0 text-zinc-500">{item.score}</span>
                        </button>
                      ))}
                    </div>
                    <div className="border-t border-zinc-800/70 pt-2">
                      <div className="mb-1 px-1 text-zinc-500">Big connectors (many links)</div>
                      {topConnectorFiles.length === 0 ? <div className="px-1 text-zinc-700">No linked files yet.</div> : topConnectorFiles.slice(0,4).map((item) => (
                        <button key={item.id} type="button" onClick={() => { setGraphViewModeOverride("files"); void selectFile(item.id); }} className="flex w-full items-center justify-between rounded-md px-1 py-1 text-left text-zinc-300 hover:bg-zinc-900/70">
                          <span className="truncate pr-2">{getFileName(item.id)}</span>
                          <span className="shrink-0 text-zinc-500">{item.score}</span>
                        </button>
                      ))}
                    </div>
                    {loopFiles.length > 0 && (
                      <div className="border-t border-zinc-800/70 pt-2">
                        <div className="mb-1 px-1 text-zinc-500">Inside loops (needs care)</div>
                        {loopFiles.slice(0,4).map((id) => (
                          <button key={id} type="button" onClick={() => { setGraphViewModeOverride("files"); void selectFile(id); }} className="block w-full truncate rounded-md px-1 py-1 text-left text-zinc-300 hover:bg-zinc-900/70">{getFileName(id)}</button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-2 shadow-lg backdrop-blur-xl">
                <div className="mb-1.5 px-1 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">
                  Extra info
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <button type="button" onClick={() => setShowStatsPanel((v) => !v)} className="rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2 py-1.5 text-[10px] text-zinc-400 hover:text-zinc-200">{showStatsPanel ? "Hide details" : "Project details"}</button>
                  <button type="button" onClick={() => setShowUnresolvedPanel((v) => !v)} className="rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2 py-1.5 text-[10px] text-zinc-400 hover:text-zinc-200">{showUnresolvedPanel ? "Hide unclear links" : "Unclear links"}</button>
                </div>
              </div>

              {showStatsPanel && stats && (
                <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-3 shadow-lg backdrop-blur-xl text-[10px] text-zinc-500">
                  <div className="mb-2 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">Project details</div>
                  <div className="space-y-1.5">
                    <div><span className="text-zinc-600">Project link:</span> <span className="break-all text-zinc-300">{stats.repositoryUrl ?? repositoryUrl}</span></div>
                    <div><span className="text-zinc-600">Version (commit):</span> <span className="break-all text-zinc-300">{stats.commitSha ?? "Not available"}</span></div>
                    <div><span className="text-zinc-600">Scanned on:</span> <span className="text-zinc-300">{stats.analyzedAt ? new Date(stats.analyzedAt).toLocaleString() : "Not available"}</span></div>
                    <div><span className="text-zinc-600">Files read:</span> <span className="text-zinc-300">{stats.parsedFiles}/{stats.totalFiles} read, {stats.failedFiles} could not be read</span></div>
                    <div><span className="text-zinc-600">Connections found:</span> <span className="text-zinc-300">{stats.resolvedInternalImports ?? stats.resolvedImports} inside project, {stats.externalImports ?? 0} outside packages, {stats.unresolvedImports} unclear</span></div>
                    <div><span className="text-zinc-600">Safety limits:</span> <span className="text-zinc-300">up to {stats.maxSourceFiles ?? 300} files, {Math.round((stats.analysisTimeoutMs ?? 300000) / 1000)}s scan limit</span></div>
                  </div>
                  <div className="mt-2 text-zinc-600">Tips: press <span className="text-zinc-400">/</span> to search, <span className="text-zinc-400">Esc</span> to clear.</div>
                </div>
              )}

              {showUnresolvedPanel && (
                <div className="rounded-xl border border-zinc-800/80 bg-[#111114]/90 p-3 shadow-lg backdrop-blur-xl">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">Unclear links</div>
                    <span className="text-[10px] text-zinc-500">{unresolvedSpecs.length}</span>
                  </div>
                  {unresolvedSpecs.length === 0 ? (
                    <div className="text-[10px] text-zinc-600">No unclear file links found.</div>
                  ) : (
                    <div className="max-h-28 space-y-1 overflow-y-auto pr-1 grapix-inspector-scroll">
                      {unresolvedSpecs.slice(0, 50).map((specifier) => (
                        <div key={specifier} className="rounded-md border border-zinc-800/80 bg-[#0c0c0f] px-2 py-1.5 text-[10px] text-zinc-400 break-all">{specifier}</div>
                      ))}
                    </div>
                  )}
                  <div className="mt-2 text-[10px] text-zinc-600">These are imports we couldn’t confidently map to a file. Outside packages are not shown as map boxes.</div>
                </div>
              )}

              {cycles.length > 0 && (
                <div className="rounded-xl border border-zinc-700/70 bg-[#151517]/95 p-2 shadow-lg backdrop-blur-xl">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-300">
                      Loops (circular links)
                    </span>
                    {selectedCycle && (
                      <span className="text-[9px] text-zinc-200">
                        {selectedCycle.length} files
                      </span>
                    )}
                  </div>

                  <select
                    value={activeCycleIndex ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;

                      if (value === "") {
                        setSelectedCycleIndex(null);
                        return;
                      }

                      selectCycle(Number(value));
                    }}
                    className="h-8 w-full rounded-lg border border-zinc-700 bg-[#0c0c0f] px-2 text-[10px] text-zinc-300 outline-none transition focus:border-zinc-300/70"
                    aria-label="Select circular dependency group"
                  >
                    <option value="">Choose a loop...</option>
                    {cycles.map((cycle, index) => (
                      <option
                        key={`${index}-${cycle[0] ?? "cycle"}`}
                        value={index}
                      >
                        Cycle {index + 1} · {cycle.length} files
                      </option>
                    ))}
                  </select>

                  {selectedCycle && (
                    <button
                      type="button"
                      onClick={() => setFocusSelection((current) => !current)}
                      className={`mt-1.5 w-full rounded-lg px-2 py-1.5 text-[10px] font-medium transition ${
                        focusSelection
                          ? "bg-zinc-200/10 text-zinc-100"
                          : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"
                      }`}
                    >
                      {focusSelection ? "Showing cycle" : "Focus this cycle"}
                    </button>
                  )}
                </div>
              )}
            </div>
          </Panel>
        )}

        {/* Controls */}
        <Controls
          position="bottom-left"
          showInteractive={false}
          className="grapix-controls"
        />

        {/* Mini map */}
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          className="grapix-minimap"
          bgColor="#111114"
          maskColor="rgba(9, 9, 11, 0.72)"
          nodeColor="#52525b"
          nodeStrokeColor="#71717a"
          nodeStrokeWidth={1}
        />

        {/* File inspector */}
        {selectedNode && (
          <Panel
            position="top-right"
            style={{
              marginTop: "76px",
              marginRight: "12px",
            }}
          >
            <FileInspector
              selectedNode={selectedNode}
              fileAnalysis={fileAnalysis}
              loading={loading}
              error={analysisError}
              onClose={handlePaneClick}
              onFileClick={selectFile}
              repositoryUrl={stats?.repositoryUrl ?? repositoryUrl}
              allFiles={nodes.map((node) => node.id)}
            />
          </Panel>
        )}
      </ReactFlow>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0 rounded-lg px-2.5 py-1.5">
      <div className="text-[9px] font-medium uppercase tracking-wider text-zinc-600">
        {label}
      </div>
      <div className="mt-0.5 text-xs font-semibold tabular-nums text-zinc-300">
        {value.toLocaleString()}
      </div>
    </div>
  );
}

function ViewButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`
        rounded-lg px-3 py-1.5
        text-[11px] font-medium transition
        ${
          active
            ? "bg-zinc-800 text-zinc-100"
            : "text-zinc-600 hover:text-zinc-300"
        }
      `}
    >
      {children}
    </button>
  );
}

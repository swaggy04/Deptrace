"use client";

import { useMemo, useState } from "react";
import type { Node } from "@xyflow/react";
import type { FileAnalysisResponse } from "../lib/api";

interface FileInspectorProps {
  selectedNode: Node;
  fileAnalysis: FileAnalysisResponse | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onFileClick: (filePath: string) => void;
  repositoryUrl?: string | null;
  allFiles?: string[];
}

type SortMode = "path" | "name" | "directory";

export default function FileInspector({
  selectedNode,
  fileAnalysis,
  loading,
  error,
  onClose,
  onFileClick,
  repositoryUrl,
  allFiles = [],
}: FileInspectorProps) {
  const filePath = selectedNode.id;
  const fileName = getFileName(filePath);
  const directory = getDirectory(filePath);
  const [filter, setFilter] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("path");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const siblings = useMemo(() => {
    const currentDir = directory;
    return allFiles
      .filter((candidate) => candidate !== filePath && getDirectory(candidate) === currentDir)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 12);
  }, [allFiles, directory, filePath]);

  const githubUrl = useMemo(
    () => buildGitHubFileUrl(repositoryUrl, filePath),
    [repositoryUrl, filePath],
  );

  const visible = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const matches = (value: string) =>
      query.length === 0 ||
      value.toLowerCase().includes(query) ||
      getFileName(value).toLowerCase().includes(query);

    const sortFiles = (files: string[]) => {
      const filtered = files.filter(matches);
      return sortFileList(filtered, sortMode);
    };

    return {
      dependenciesDirect: sortFiles(fileAnalysis?.dependencies.direct ?? []),
      dependenciesTransitive: sortFiles(fileAnalysis?.dependencies.transitive ?? []),
      dependentsDirect: sortFiles(fileAnalysis?.dependents.direct ?? []),
      dependentsTransitive: sortFiles(fileAnalysis?.dependents.transitive ?? []),
      impact: sortFiles(fileAnalysis?.impact.affectedFiles ?? []),
    };
  }, [fileAnalysis, filter, sortMode]);

  async function handleCopyPath() {
    try {
      await navigator.clipboard.writeText(filePath);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    } finally {
      window.setTimeout(() => setCopyState("idle"), 1500);
    }
  }

  return (
    <aside className="flex max-h-[min(720px,calc(100vh-104px))] w-[360px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-2xl border border-zinc-800/90 bg-[#111114]/96 shadow-[0_24px_80px_rgba(0,0,0,0.55)] backdrop-blur-xl">
      <div className="shrink-0 border-b border-zinc-800/80 bg-gradient-to-b from-zinc-900/70 to-transparent px-4 py-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="text-[9px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                File inspector
              </div>
              {loading && (
                <span className="inline-flex items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900/80 px-2 py-0.5 text-[9px] text-zinc-400">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-300" />
                  Loading
                </span>
              )}
            </div>
            <div className="mt-1 text-[10px] text-zinc-500">
              Plain-English view of what this file uses and what uses it.
            </div>

            <div className="mt-2 flex min-w-0 items-start gap-3">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-950/80 text-[10px] font-semibold tracking-wide text-zinc-300">
                {getFileBadge(fileName)}
              </div>

              <div className="min-w-0">
                <div className="break-all text-[15px] font-semibold leading-5 tracking-tight text-zinc-100">
                  {fileName}
                </div>
                <div className="mt-1 break-all text-[10px] leading-4 text-zinc-500" title={filePath}>
                  {filePath}
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-zinc-500 transition hover:border-zinc-800 hover:bg-zinc-900 hover:text-zinc-200"
          >
            <span aria-hidden="true" className="text-base leading-none">x</span>
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyPath()}
            className="rounded-md border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-[10px] text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-200"
          >
            {copyState === "copied" ? "Copied path" : copyState === "failed" ? "Copy failed" : "Copy path"}
          </button>
          {githubUrl && (
            <a
              href={githubUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-md border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-[10px] text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-200"
            >
              Open on GitHub
            </a>
          )}
        </div>

        <div className="mt-3 rounded-xl border border-zinc-800/80 bg-zinc-950/40 px-2.5 py-2">
          <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">
            Where this file lives
          </div>
          <div className="flex flex-wrap items-center gap-1 text-[10px] text-zinc-500">
            {filePath.split("/").map((segment, index, segments) => {
              const isLast = index === segments.length - 1;
              return (
                <span key={`${segment}-${index}`} className="flex items-center gap-1">
                  <span className={isLast ? "font-medium text-zinc-200" : "text-zinc-500"}>
                    {segment}
                  </span>
                  {!isLast && <span className="text-zinc-700">/</span>}
                </span>
              );
            })}
          </div>
        </div>

        {siblings.length > 0 && (
          <details className="mt-2 rounded-xl border border-zinc-800/70 bg-zinc-950/30">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-500 transition hover:text-zinc-300">
              <span>Other files in this folder</span>
              <span className="tabular-nums normal-case tracking-normal text-zinc-600">{siblings.length}</span>
            </summary>
            <div className="border-t border-zinc-800/70 px-2 py-2">
              <div className="max-h-28 space-y-1 overflow-y-auto pr-1 grapix-inspector-scroll">
                {siblings.map((sibling) => (
                  <button
                    key={sibling}
                    type="button"
                    title={`Open ${sibling}`}
                    onClick={() => onFileClick(sibling)}
                    className="block w-full rounded-lg border border-zinc-800/70 bg-[#0c0c0f] px-2 py-1.5 text-left text-[10px] text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-200"
                  >
                    {getFileName(sibling)}
                  </button>
                ))}
              </div>
            </div>
          </details>
        )}
      </div>

      {loading && (
        <div className="px-4 py-8">
          <div className="flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-3">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-700 border-t-zinc-200" />
            <div>
              <div className="text-xs font-medium text-zinc-300">
                Reading how this file connects...
              </div>
              <div className="mt-0.5 text-[10px] text-zinc-600">
                Checking what it uses, what uses it, and what it can affect
              </div>
            </div>
          </div>
        </div>
      )}

      {error && !loading && (
        <div className="border-b border-zinc-800/80 px-4 py-4">
          <div className="rounded-xl border border-red-900/40 bg-red-950/20 px-3 py-3">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-red-300/80">
              Could not load file analysis
            </div>
            <div className="mt-1 text-[11px] leading-5 text-zinc-300">{error}</div>
          </div>
        </div>
      )}

      {fileAnalysis && !loading && !error && (
        <>
          <div className="grid grid-cols-3 gap-2 border-b border-zinc-800/80 px-4 py-3.5">
            <InspectorMetric label="Uses" value={fileAnalysis.dependencies.direct.length} hint={`${fileAnalysis.dependencies.transitive.length} indirect`} />
            <InspectorMetric label="Used by" value={fileAnalysis.dependents.direct.length} hint={`${fileAnalysis.dependents.transitive.length} indirect`} />
            <InspectorMetric label="Can affect" value={fileAnalysis.impact.affectedFiles.length} hint="files" accent />
          </div>
          <div className="border-b border-zinc-800/80 px-4 py-3">
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/40 px-3 py-2.5">
              <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">Why this matters</div>
              <div className="mt-1 text-[11px] leading-5 text-zinc-400">
                {fileAnalysis.impact.affectedFiles.length >= 10
                  ? "This file is important. Changing it could affect many other files."
                  : fileAnalysis.dependents.direct.length >= 3
                    ? "Several files depend on this one, so changes here can ripple outward."
                    : fileAnalysis.dependencies.direct.length === 0 && fileAnalysis.dependents.direct.length === 0
                      ? "This file looks separate right now. Changes are less likely to affect others."
                      : "This file has a small/local connection footprint."}
              </div>
            </div>
          </div>

          <div className="border-b border-zinc-800/80 px-4 py-3">
            <div className="flex gap-2">
              <input
                type="text"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Find a related file..."
                aria-label="Filter related files"
                className="h-8 min-w-0 flex-1 rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2.5 text-[10px] text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-zinc-600"
              />
              <select
                value={sortMode}
                onChange={(event) => setSortMode(event.target.value as SortMode)}
                aria-label="Sort related files"
                className="h-8 rounded-lg border border-zinc-800 bg-[#0c0c0f] px-2 text-[10px] text-zinc-300 outline-none focus:border-zinc-600"
              >
                <option value="path">Path</option>
                <option value="name">File name</option>
                <option value="directory">Folder</option>
              </select>
            </div>
            {filter.trim() && (
              <div className="mt-2 text-[10px] text-zinc-600">
                Showing matches for “{filter.trim()}”
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto grapix-inspector-scroll">
            <AnalysisSection title="Dependencies" description="Files this file uses directly" direct={visible.dependenciesDirect} transitive={visible.dependenciesTransitive} directLabel="Directly uses" transitiveLabel="Also uses (indirectly)" emptyDirectText="No dependencies" emptyTransitiveText="No indirect dependencies" onFileClick={onFileClick} totalDirect={fileAnalysis.dependencies.direct.length} totalTransitive={fileAnalysis.dependencies.transitive.length} />
            <AnalysisSection title="Dependents" description="Files that use this file" direct={visible.dependentsDirect} transitive={visible.dependentsTransitive} directLabel="Directly used by" transitiveLabel="Also affected (indirectly)" emptyDirectText="No dependents" emptyTransitiveText="No indirect dependents" onFileClick={onFileClick} totalDirect={fileAnalysis.dependents.direct.length} totalTransitive={fileAnalysis.dependents.transitive.length} />
            <section className="px-4 py-4">
              <div className="mb-3 flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-zinc-200">Impact</div>
                  <div className="mt-0.5 text-[10px] text-zinc-600">If you change this file, these files may be affected</div>
                </div>
                <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[10px] font-medium tabular-nums text-zinc-400">
                  {visible.impact.length}{visible.impact.length !== fileAnalysis.impact.affectedFiles.length ? ` / ${fileAnalysis.impact.affectedFiles.length}` : ""}
                </span>
              </div>

              {fileAnalysis.impact.affectedFiles.length === 0 ? (
                <EmptyState title="No affected files" text="Changing this file does not currently impact other analyzed files." />
              ) : visible.impact.length === 0 ? (
                <EmptyText text="No files match the current filter." />
              ) : (
                <FileList files={visible.impact} onFileClick={onFileClick} maxHeightClass="max-h-44" />
              )}
            </section>
          </div>
        </>
      )}

      {!fileAnalysis && !loading && !error && (
        <div className="px-4 py-8">
          <EmptyState title="No analysis available" text="Select a file in the graph to inspect its relationships." />
        </div>
      )}
    </aside>
  );
}

function AnalysisSection({
  title,
  description,
  direct,
  transitive,
  onFileClick,
  totalDirect,
  totalTransitive,
  directLabel = "Direct",
  transitiveLabel = "Indirect",
  emptyDirectText,
  emptyTransitiveText,
}: {
  title: string;
  description: string;
  direct: string[];
  transitive: string[];
  onFileClick: (filePath: string) => void;
  totalDirect: number;
  totalTransitive: number;
  directLabel?: string;
  transitiveLabel?: string;
  emptyDirectText?: string;
  emptyTransitiveText?: string;
}) {
  const total = new Set([...direct, ...transitive]).size;

  return (
    <section className="border-b border-zinc-800/80 px-4 py-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-xs font-semibold text-zinc-200">{title}</div>
          <div className="mt-0.5 text-[10px] text-zinc-600">{description}</div>
        </div>
        <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[10px] font-medium tabular-nums text-zinc-400">
          {total}
        </span>
      </div>

      <div className="space-y-3">
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-600">{directLabel}</div>
            <span className="text-[10px] tabular-nums text-zinc-700">{direct.length}{direct.length !== totalDirect ? ` / ${totalDirect}` : ""}</span>
          </div>
          {totalDirect === 0
            ? <EmptyText text={emptyDirectText ?? "None"} />
            : direct.length === 0
              ? <EmptyText text="No files match the current filter." />
              : <FileList files={direct} onFileClick={onFileClick} />}
        </div>

        <details className="group rounded-xl border border-zinc-800/70 bg-zinc-950/30">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-zinc-500 transition hover:text-zinc-300">
            <span>{transitiveLabel}</span>
            <span className="flex items-center gap-2 normal-case tracking-normal text-zinc-600">
              <span className="tabular-nums">{transitive.length}{transitive.length !== totalTransitive ? ` / ${totalTransitive}` : ""}</span>
              <span aria-hidden="true" className="text-xs leading-none transition-transform duration-150 group-open:rotate-180">v</span>
            </span>
          </summary>
          <div className="border-t border-zinc-800/70 px-3 py-3">
            {totalTransitive === 0
              ? <EmptyText text={emptyTransitiveText ?? "None"} />
              : transitive.length === 0
                ? <EmptyText text="No files match the current filter." />
                : <FileList files={transitive} onFileClick={onFileClick} />}
          </div>
        </details>
      </div>
    </section>
  );
}

function FileList({
  files,
  onFileClick,
  maxHeightClass = "max-h-36",
}: {
  files: string[];
  onFileClick: (filePath: string) => void;
  maxHeightClass?: string;
}) {
  return (
    <div className={`grapix-inspector-scroll space-y-1.5 overflow-y-auto pr-1 ${maxHeightClass}`}>
      {files.map((file) => {
        const fileName = getFileName(file);
        const directory = getDirectory(file);

        return (
          <button
            key={file}
            type="button"
            title={`Open ${file}`}
            onClick={() => onFileClick(file)}
            className="group block w-full rounded-xl border border-zinc-800/80 bg-[#0c0c0f] px-3 py-2.5 text-left transition hover:border-zinc-600 hover:bg-zinc-900/90"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-zinc-300 group-hover:text-zinc-100">{fileName}</div>
                <div className="mt-0.5 line-clamp-2 break-all text-[10px] leading-4 text-zinc-600 group-hover:text-zinc-500">{directory || file}</div>
              </div>
              <span aria-hidden="true" className="mt-0.5 shrink-0 text-[10px] text-zinc-700 transition group-hover:text-zinc-400">-&gt;</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

function EmptyState({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/30 px-3 py-4">
      <div className="text-[11px] font-medium text-zinc-400">{title}</div>
      <div className="mt-1 text-[10px] leading-4 text-zinc-600">{text}</div>
    </div>
  );
}

function EmptyText({ text }: { text: string }) {
  return <p className="px-0.5 text-[10px] text-zinc-700">{text}</p>;
}

function InspectorMetric({
  label,
  value,
  hint,
  accent = false,
}: {
  label: string;
  value: number;
  hint: string;
  accent?: boolean;
}) {
  return (
    <div className={`rounded-xl border px-2.5 py-2.5 ${accent ? "border-zinc-700/80 bg-zinc-100/[0.04]" : "border-zinc-800/80 bg-[#0c0c0f]"}`}>
      <div className="text-[9px] font-medium uppercase tracking-[0.14em] text-zinc-600">{label}</div>
      <div className="mt-1.5 text-lg font-semibold leading-none tabular-nums text-zinc-100">{value.toLocaleString()}</div>
      <div className="mt-1.5 text-[9px] text-zinc-600">{hint}</div>
    </div>
  );
}

function sortFileList(files: string[], sortMode: SortMode) {
  return [...files].sort((a, b) => {
    if (sortMode === "name") {
      const byName = getFileName(a).localeCompare(getFileName(b));
      if (byName !== 0) return byName;
    }

    if (sortMode === "directory") {
      const byDir = getDirectory(a).localeCompare(getDirectory(b));
      if (byDir !== 0) return byDir;
      const byName = getFileName(a).localeCompare(getFileName(b));
      if (byName !== 0) return byName;
    }

    return a.localeCompare(b);
  });
}

function buildGitHubFileUrl(repositoryUrl: string | null | undefined, filePath: string) {
  if (!repositoryUrl) return null;

  try {
    const url = new URL(repositoryUrl);
    if (url.hostname !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
    return `https://github.com/${owner}/${repo}/blob/HEAD/${normalizedPath
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
  } catch {
    return null;
  }
}

function getFileName(filePath: string) {
  return filePath.replace(/\\/g, "/").split("/").pop() ?? filePath;
}

function getDirectory(filePath: string) {
  const normalized = filePath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts.length <= 1) return "";
  return parts.slice(0, -1).join("/");
}

function getFileBadge(fileName: string) {
  const extension = fileName.includes(".")
    ? fileName.split(".").pop()?.toLowerCase()
    : undefined;

  switch (extension) {
    case "ts":
    case "tsx":
      return "TS";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "JS";
    case "json":
      return "{}";
    case "css":
    case "scss":
      return "CSS";
    case "md":
      return "MD";
    default:
      return "FILE";
  }
}

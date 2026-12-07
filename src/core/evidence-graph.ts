import type { EvidenceGraph, GraphEdge, GraphNode } from "./wiki-manager.ts";
import type { CourseWiki } from "./course-wiki.ts";

export type VerifyReport = Awaited<ReturnType<CourseWiki["verify"]>>;
export type GraphFilter = "all" | "issues" | "stale" | "uncovered";

export interface VerifySnapshot {
  report: VerifyReport;
  graph: EvidenceGraph;
}

export interface BlastRadius {
  focus: string;
  upstream: Set<string>;
  downstream: Set<string>;
  connectedNodes: Set<string>;
  connectedEdges: Set<GraphEdge>;
}

export interface IssueGroup {
  id: string;
  label: string;
  tone: "is-danger" | "is-warn" | "is-info" | "is-muted";
  paths: string[];
}

export interface GraphProjection {
  mode: "graph" | "summary";
  filter: GraphFilter;
  totalNodes: number;
  totalEdges: number;
  visibleNodes: GraphNode[];
  visibleEdges: GraphEdge[];
  focus?: string;
  blast?: BlastRadius;
  issueGroups: IssueGroup[];
  neighborPage: number;
  totalNeighborPages: number;
  totalNeighbors: number;
}

export const defaultGraphCaps = { maxNodes: 40, maxEdges: 80, pageSize: 20 } as const;

export function reportHasIssues(report: VerifyReport) {
  return Boolean(
    report.state_error ||
    !report.index_path ||
    report.broken_links.length ||
    report.orphan_pages.length ||
    report.stale_sources.length ||
    report.unreachable_sources.length ||
    report.uncovered_sources.length ||
    report.source_changed.length,
  );
}

export function defaultGraphFilter(report: VerifyReport): GraphFilter {
  return !report.state_error && reportHasIssues(report) ? "issues" : "all";
}

export function traceBlastRadius(graph: EvidenceGraph, startPath: string): BlastRadius {
  const forward = new Map<string, GraphEdge[]>();
  const reverse = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    const out = forward.get(edge.from) ?? [];
    out.push(edge);
    forward.set(edge.from, out);
    const incoming = reverse.get(edge.to) ?? [];
    incoming.push(edge);
    reverse.set(edge.to, incoming);
  }
  const downstream = new Set<string>();
  const upstream = new Set<string>();
  const connectedEdges = new Set<GraphEdge>();

  const walk = (start: string, adj: Map<string, GraphEdge[]>, target: Set<string>, nextNode: (edge: GraphEdge) => string) => {
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length) {
      const current = queue.shift()!;
      for (const edge of adj.get(current) ?? []) {
        connectedEdges.add(edge);
        const next = nextNode(edge);
        if (!seen.has(next)) {
          seen.add(next);
          target.add(next);
          queue.push(next);
        }
      }
    }
  };

  walk(startPath, forward, downstream, edge => edge.to);
  walk(startPath, reverse, upstream, edge => edge.from);

  const connectedNodes = new Set<string>([startPath, ...upstream, ...downstream]);
  return { focus: startPath, upstream, downstream, connectedNodes, connectedEdges };
}

export function buildIssueGroups(graph: EvidenceGraph, report: VerifyReport): IssueGroup[] {
  const brokenSources = [...new Set(report.broken_links.map(link => link.source))].sort();
  const staleNodes = new Set<string>([
    ...report.stale_sources,
    ...report.source_changed,
    ...graph.edges.filter(edge => edge.statuses?.includes("stale")).flatMap(edge => [edge.from, edge.to]),
  ]);
  const missingSources = graph.nodes.filter(node => node.kind === "missing-source").map(node => node.path);
  const groups: IssueGroup[] = [
    { id: "broken", label: "Broken links", tone: "is-danger", paths: brokenSources },
    { id: "missing", label: "Missing cited sources", tone: "is-danger", paths: missingSources },
    { id: "stale", label: "Stale citations & changed sources", tone: "is-warn", paths: [...staleNodes].sort() },
    { id: "orphan", label: "Orphan concept pages", tone: "is-warn", paths: [...report.orphan_pages].sort() },
    { id: "unreachable", label: "Unreachable cited sources", tone: "is-warn", paths: [...report.unreachable_sources].sort() },
    { id: "uncovered", label: "Uncovered sources", tone: "is-muted", paths: report.state_error ? [] : [...report.uncovered_sources].sort() },
  ];
  return groups.filter(group => group.paths.length > 0);
}

function isIssueNode(node: GraphNode) {
  return Boolean(
    node.broken_links > 0 ||
    node.source_changed ||
    node.status === "orphan" ||
    node.status === "stale" ||
    node.status === "unreachable" ||
    node.status === "uncovered" ||
    node.status === "missing",
  );
}

function isIssueEdge(edge: GraphEdge) {
  return Boolean(edge.statuses?.includes("stale") || edge.statuses?.includes("missing"));
}

export function projectEvidenceGraph(
  graph: EvidenceGraph,
  report: VerifyReport,
  options: { filter: GraphFilter; focus?: string; page?: number; maxNodes?: number; maxEdges?: number; pageSize?: number },
): GraphProjection {
  const maxNodes = options.maxNodes ?? defaultGraphCaps.maxNodes;
  const maxEdges = options.maxEdges ?? defaultGraphCaps.maxEdges;
  const pageSize = options.pageSize ?? defaultGraphCaps.pageSize;
  const nodeByPath = new Map(graph.nodes.map(node => [node.path, node]));
  const focus = options.focus && nodeByPath.has(options.focus) ? options.focus : undefined;
  const selected = new Set<string>();
  const addWithNeighbors = (paths: Iterable<string>) => {
    for (const path of paths) {
      if (nodeByPath.has(path)) selected.add(path);
    }
    const base = new Set(selected);
    for (const edge of graph.edges) {
      if (base.has(edge.from) || base.has(edge.to)) {
        selected.add(edge.from);
        selected.add(edge.to);
      }
    }
  };

  if (options.filter === "all") {
    for (const node of graph.nodes) selected.add(node.path);
  } else if (options.filter === "issues") {
    const seeds = new Set<string>();
    for (const node of graph.nodes) if (isIssueNode(node)) seeds.add(node.path);
    for (const edge of graph.edges) if (isIssueEdge(edge)) { seeds.add(edge.from); seeds.add(edge.to); }
    addWithNeighbors(seeds);
  } else if (options.filter === "stale") {
    const seeds = new Set<string>();
    for (const node of graph.nodes) {
      if (node.status === "stale" || node.source_changed || node.kind === "missing-source") seeds.add(node.path);
    }
    for (const edge of graph.edges) {
      if (edge.statuses?.includes("stale") || edge.statuses?.includes("missing")) {
        seeds.add(edge.from);
        seeds.add(edge.to);
      }
    }
    addWithNeighbors(seeds);
  } else if (options.filter === "uncovered") {
    for (const node of graph.nodes) {
      if (node.status === "uncovered" || node.status === "linked_only" || node.status === "unreachable" || node.status === "orphan") {
        selected.add(node.path);
      }
    }
    addWithNeighbors(selected);
  }

  const issueGroups = buildIssueGroups(graph, report)
    .map(group => ({ ...group, paths: group.paths.filter(path => selected.has(path)) }))
    .filter(group => group.paths.length > 0);
  if (focus) selected.add(focus);

  const filteredNodes = graph.nodes.filter(node => selected.has(node.path));
  const filteredEdges = graph.edges.filter(edge => selected.has(edge.from) && selected.has(edge.to));
  const blast = focus ? traceBlastRadius({ ...graph, nodes: filteredNodes, edges: filteredEdges }, focus) : undefined;

  if (filteredNodes.length <= maxNodes && filteredEdges.length <= maxEdges) {
    return {
      mode: "graph",
      filter: options.filter,
      totalNodes: filteredNodes.length,
      totalEdges: filteredEdges.length,
      visibleNodes: filteredNodes,
      visibleEdges: filteredEdges,
      focus,
      blast,
      issueGroups,
      neighborPage: 1,
      totalNeighborPages: 1,
      totalNeighbors: 0,
    };
  }

  const index = options.filter === "all" ? filteredNodes.find(node => node.kind === "index")?.path : undefined;
  const effectiveFocus = focus ?? index ?? issueGroups[0]?.paths[0] ?? filteredNodes[0]?.path;
  if (!effectiveFocus) {
    return {
      mode: "summary",
      filter: options.filter,
      totalNodes: 0,
      totalEdges: 0,
      visibleNodes: [],
      visibleEdges: [],
      issueGroups,
      neighborPage: 1,
      totalNeighborPages: 1,
      totalNeighbors: 0,
    };
  }

  const oneHopEdges = filteredEdges.filter(edge => edge.from === effectiveFocus || edge.to === effectiveFocus);
  const neighborPaths = [...new Set(oneHopEdges.map(edge => edge.from === effectiveFocus ? edge.to : edge.from))].sort();
  const cappedPageSize = Math.max(1, Math.min(pageSize, maxNodes - 1));
  const totalNeighborPages = Math.max(1, Math.ceil(neighborPaths.length / cappedPageSize));
  const neighborPage = Math.min(Math.max(1, options.page ?? 1), totalNeighborPages);
  const pageNeighbors = neighborPaths.slice((neighborPage - 1) * cappedPageSize, neighborPage * cappedPageSize);
  const visibleSet = new Set<string>([effectiveFocus, ...pageNeighbors]);
  const visibleNodes = filteredNodes.filter(node => visibleSet.has(node.path)).slice(0, maxNodes);
  const finalSet = new Set(visibleNodes.map(node => node.path));
  const visibleEdges = oneHopEdges.filter(edge => finalSet.has(edge.from) && finalSet.has(edge.to)).slice(0, maxEdges);

  return {
    mode: "summary",
    filter: options.filter,
    totalNodes: filteredNodes.length,
    totalEdges: filteredEdges.length,
    visibleNodes,
    visibleEdges,
    focus: effectiveFocus,
    blast: traceBlastRadius({ ...graph, nodes: visibleNodes, edges: visibleEdges }, effectiveFocus),
    issueGroups,
    neighborPage,
    totalNeighborPages,
    totalNeighbors: neighborPaths.length,
  };
}

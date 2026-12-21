import { ItemView, Notice, setIcon, type WorkspaceLeaf } from "obsidian";
import {
  defaultGraphFilter,
  projectEvidenceGraph,
  type GraphFilter,
  type GraphProjection,
  type VerifySnapshot,
} from "../core/evidence-graph.ts";
import type { CitationEdgeStatus, GraphEdge, GraphNode, GraphNodeStatus } from "../core/wiki-manager.ts";
import { errorMessage } from "../mcp/protocol.ts";
import { addReviewPrompt, renderReviewList, ReviewPagination } from "./citation-review.ts";
import type CourseWikiPlugin from "./main.ts";

export const graphType = "course-wiki-graph";

const colWidth = 228;
const colGap = 88;
const cardHeight = 68;
const rowGap = 14;
const padX = 16;
const padY = 16;

function nodeStatusLabel(status: GraphNodeStatus) {
  switch (status) {
    case "index": return "Index";
    case "reachable": return "Reachable";
    case "orphan": return "Orphan";
    case "verified": return "Verified";
    case "stale": return "Stale";
    case "unreachable": return "Unreachable";
    case "linked_only": return "Linked only";
    case "uncovered": return "Uncovered";
    case "missing": return "Missing";
    case "unknown": return "Unknown";
  }
}

function nodeStatusTone(status: GraphNodeStatus) {
  switch (status) {
    case "index":
    case "reachable":
    case "verified":
      return "is-ok";
    case "orphan":
    case "stale":
    case "unreachable":
      return "is-warn";
    case "missing":
      return "is-danger";
    case "linked_only":
      return "is-info";
    default:
      return "is-muted";
  }
}

function edgeTone(edge: GraphEdge) {
  if (edge.kind === "cites") {
    if (edge.statuses?.includes("missing")) return "is-danger";
    if (edge.statuses?.includes("stale")) return "is-warn";
    return "is-ok";
  }
  return edge.kind === "links-source" ? "is-info" : "is-nav";
}

function edgeLabel(edge: GraphEdge) {
  if (edge.kind === "cites") {
    const statuses: CitationEdgeStatus[] = edge.statuses ?? ["current"];
    return `cites (${statuses.join(", ")})`;
  }
  return edge.kind === "links-source" ? "links source" : "navigates";
}

function columnIndex(node: GraphNode) {
  if (node.kind === "index") return 0;
  if (node.kind === "concept") return 1;
  return 2;
}

export class EvidenceGraphView extends ItemView {
  private course?: string;
  private snapshot?: VerifySnapshot;
  private filter: GraphFilter = "all";
  private focusPath?: string;
  private reviewFocus?: string;
  private reviewPagination = new ReviewPagination();
  private neighborPage = 1;
  private loadSeq = 0;

  constructor(leaf: WorkspaceLeaf, private readonly owner: CourseWikiPlugin) {
    super(leaf);
  }

  getViewType() { return graphType; }
  getDisplayText() { return this.snapshot ? `Evidence graph · ${this.snapshot.report.display_name}` : "Evidence graph"; }
  getIcon() { return "git-fork"; }

  get targetCourse() { return this.course; }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("course-wiki-graph-root");
    if (this.snapshot) this.render();
    else this.renderEmpty("Choose an indexed folder from Evidence Wiki MCP to inspect its evidence provenance graph.");
    await Promise.resolve();
  }

  async onClose() {
    this.loadSeq++;
    this.contentEl.empty();
    await Promise.resolve();
  }

  showSnapshot(snapshot: VerifySnapshot, options?: { filter?: GraphFilter; focus?: string }) {
    this.loadSeq++;
    this.course = snapshot.report.course;
    this.snapshot = snapshot;
    this.filter = options?.filter ?? (options?.focus ? "all" : defaultGraphFilter(snapshot.report));
    this.focusPath = options?.focus;
    this.neighborPage = 1;
    this.render();
  }

  async loadCourse(course: string, options?: { filter?: GraphFilter; focus?: string; useCached?: boolean }) {
    const seq = ++this.loadSeq;
    this.course = course;
    try {
      const snapshot = await this.owner.getGraphSnapshot(course, options?.useCached ?? true);
      if (seq !== this.loadSeq) return;
      this.snapshot = snapshot;
      this.filter = options?.filter ?? (options?.focus ? "all" : defaultGraphFilter(snapshot.report));
      this.focusPath = options?.focus;
      this.neighborPage = 1;
      this.render();
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.renderEmpty(`Could not build evidence graph: ${errorMessage(error)}`);
    }
  }

  async refreshIfAffected(affected?: ReadonlySet<string>) {
    if (!this.course) return;
    if (affected && !affected.has(this.course)) return;
    const prevFilter = this.filter;
    const prevFocus = this.focusPath;
    await this.loadCourse(this.course, { filter: prevFilter, focus: prevFocus, useCached: false });
  }

  private renderEmpty(message: string) {
    const root = this.contentEl;
    root.empty();
    const box = root.createDiv({ cls: "course-wiki-empty course-wiki-graph-empty" });
    box.createEl("p", { text: message });
  }

  private render() {
    const root = this.contentEl;
    root.empty();
    const snapshot = this.snapshot;
    if (!snapshot) {
      this.renderEmpty("No evidence graph loaded.");
      return;
    }
    const { report, graph } = snapshot;
    const projection = projectEvidenceGraph(graph, report, {
      filter: this.filter,
      focus: this.focusPath,
      page: this.neighborPage,
    });
    const header = root.createDiv({ cls: "course-wiki-graph-header" });
    const titleGroup = header.createDiv({ cls: "course-wiki-graph-title-group" });
    titleGroup.createEl("h2", { cls: "course-wiki-graph-title", text: report.display_name });
    titleGroup.createSpan({
      cls: "course-wiki-muted",
      text: `${graph.nodes.length} nodes · ${graph.edges.length} edges` + (report.state_error ? "" :
        ` · ${report.verified_sources.length} verified · ${report.stale_sources.length} stale · ${report.uncovered_sources.length} uncovered`),
    });

    const controls = header.createDiv({ cls: "course-wiki-graph-controls" });
    const filters: [GraphFilter, string][] = [
      ["all", "All"],
      ["issues", "Issues only"],
      ["stale", "Stale"],
      ["uncovered", "Uncovered"],
    ];
    const filterBar = controls.createDiv({ cls: "course-wiki-graph-filters", attr: { role: "group", "aria-label": "Graph filters" } });
    for (const [id, label] of filters) {
      const btn = filterBar.createEl("button", {
        text: label,
        cls: `course-wiki-graph-filter${this.filter === id ? " is-active" : ""}`,
        attr: { type: "button", "aria-pressed": String(this.filter === id) },
      });
      btn.addEventListener("click", () => {
        if (this.filter === id) return;
        this.filter = id;
        this.focusPath = undefined;
        this.neighborPage = 1;
        this.render();
      });
    }

    const refreshBtn = controls.createEl("button", { text: "Refresh", attr: { type: "button" } });
    refreshBtn.addEventListener("click", () => {
      if (this.course) void this.owner.refreshCitationState(this.course).catch(error => {
        new Notice(`Could not refresh evidence graph: ${errorMessage(error)}`);
      });
    });

    if (report.state_error) {
      root.createDiv({
        cls: "course-wiki-alert course-wiki-graph-banner",
        text: `Citation state could not be read (${report.state_error}). Showing resolved links only; coverage status is unavailable.`,
      });
    } else if (!report.index_path) {
      root.createDiv({
        cls: "course-wiki-graph-banner course-wiki-muted",
        text: "Wiki Index is missing. Concept pages appear as orphans until an Index links to them.",
      });
    }

    if (projection.mode === "summary") {
      this.renderSummaryBar(root, projection);
    }

    if (!projection.visibleNodes.length) {
      const empty = root.createDiv({ cls: "course-wiki-empty course-wiki-graph-empty" });
      empty.createEl("p", {
        text: this.filter === "all"
          ? "This folder has no notes to display yet."
          : "No nodes match this filter. Switch to All to view the full folder graph.",
      });
      if (this.filter !== "all") {
        const showAll = empty.createEl("button", { text: "Show all nodes", cls: "mod-cta", attr: { type: "button" } });
        showAll.addEventListener("click", () => { this.filter = "all"; this.render(); });
      }
      return;
    }

    this.renderLayeredGraph(root, projection);
    this.renderInspector(root, projection, snapshot);
  }

  private renderSummaryBar(root: HTMLElement, projection: GraphProjection) {
    const bar = root.createDiv({ cls: "course-wiki-panel course-wiki-graph-summary" });
    bar.createDiv({
      cls: "course-wiki-muted",
      text: `Large graph (${projection.totalNodes} matching nodes, ${projection.totalEdges} edges). Showing 1-hop neighborhood around the focused note (${projection.visibleNodes.length} shown).`,
    });
    if (projection.issueGroups.length) {
      const groups = bar.createDiv({ cls: "course-wiki-graph-issue-groups" });
      for (const group of projection.issueGroups) {
        const details = groups.createEl("details", { cls: "course-wiki-group" });
        const summary = details.createEl("summary");
        summary.createSpan({ text: group.label });
        summary.createSpan({ cls: `course-wiki-pill ${group.tone}`, text: String(group.paths.length) });
        const list = details.createEl("ul", { cls: "course-wiki-list" });
        for (const path of group.paths.slice(0, 20)) {
          const btn = list.createEl("li").createEl("button", { text: path, cls: "course-wiki-list-row", attr: { type: "button" } });
          btn.addEventListener("click", () => {
            this.focusPath = path;
            this.neighborPage = 1;
            this.render();
          });
        }
        if (group.paths.length > 20) {
          details.createDiv({ cls: "course-wiki-helper", text: `Showing first 20 of ${group.paths.length}.` });
        }
      }
    }
    if (projection.totalNeighborPages > 1) {
      const pager = bar.createDiv({ cls: "course-wiki-graph-pager" });
      const prev = pager.createEl("button", { text: "Previous", attr: { type: "button" } });
      prev.disabled = projection.neighborPage <= 1;
      prev.addEventListener("click", () => {
        this.neighborPage = Math.max(1, projection.neighborPage - 1);
        this.render();
      });
      pager.createSpan({
        cls: "course-wiki-muted",
        text: `Page ${projection.neighborPage} / ${projection.totalNeighborPages} (${projection.totalNeighbors} neighbors)`,
      });
      const next = pager.createEl("button", { text: "Next", attr: { type: "button" } });
      next.disabled = projection.neighborPage >= projection.totalNeighborPages;
      next.addEventListener("click", () => {
        this.neighborPage = Math.min(projection.totalNeighborPages, projection.neighborPage + 1);
        this.render();
      });
    }
  }

  private renderLayeredGraph(root: HTMLElement, projection: GraphProjection) {
    const columns: GraphNode[][] = [[], [], []];
    for (const node of projection.visibleNodes) columns[columnIndex(node)].push(node);

    const maxRows = Math.max(1, ...columns.map(col => col.length));
    const width = padX * 2 + colWidth * 3 + colGap * 2;
    const height = padY * 2 + 28 + maxRows * cardHeight + Math.max(0, maxRows - 1) * rowGap;

    const coords = new Map<string, { x: number; y: number; col: number }>();
    columns.forEach((colNodes, col) => {
      const x = padX + col * (colWidth + colGap);
      colNodes.forEach((node, row) => {
        const y = padY + 28 + row * (cardHeight + rowGap);
        coords.set(node.path, { x, y, col });
      });
    });

    const scroll = root.createDiv({ cls: "course-wiki-graph-scroll" });
    const stage = scroll.createDiv({ cls: "course-wiki-graph-stage" });
    stage.style?.setProperty("--cw-graph-w", `${width}px`);
    stage.style?.setProperty("--cw-graph-h", `${height}px`);

    const svg = stage.createSvg("svg", {
      cls: "course-wiki-graph-svg",
      attr: { viewBox: `0 0 ${width} ${height}`, width: String(width), height: String(height), "aria-hidden": "true" },
    });

    const blast = projection.blast;
    for (const edge of projection.visibleEdges) {
      const from = coords.get(edge.from);
      const to = coords.get(edge.to);
      if (!from || !to) continue;
      let d: string;
      if (from.col === to.col) {
        const x = from.x + colWidth;
        const y1 = from.y + cardHeight / 2;
        const y2 = to.y + cardHeight / 2;
        const bend = Math.min(48, Math.max(24, Math.abs(y2 - y1) * 0.3));
        d = `M ${x} ${y1} C ${x + bend} ${y1}, ${x + bend} ${y2}, ${x} ${y2}`;
      } else {
        const forward = from.col < to.col;
        const x1 = forward ? from.x + colWidth : from.x;
        const x2 = forward ? to.x : to.x + colWidth;
        const y1 = from.y + cardHeight / 2;
        const y2 = to.y + cardHeight / 2;
        const dx = Math.abs(x2 - x1) * 0.48;
        const c1x = forward ? x1 + dx : x1 - dx;
        const c2x = forward ? x2 - dx : x2 + dx;
        d = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
      }
      const highlighted = blast ? blast.connectedEdges.has(edge) : true;
      const cls = ["course-wiki-graph-edge", edgeTone(edge), ...(blast ? [highlighted ? "is-highlighted" : "is-dimmed"] : [])];
      svg.createSvg("path", { cls, attr: { d } });
    }

    const colTitles = ["Wiki Index", "Concept Pages", "Source Notes"];
    const grid = stage.createDiv({ cls: "course-wiki-graph-columns" });
    columns.forEach((colNodes, col) => {
      const colEl = grid.createDiv({ cls: "course-wiki-graph-column" });
      colEl.createDiv({ cls: "course-wiki-graph-col-head", text: `${colTitles[col]} (${colNodes.length})` });
      for (const node of colNodes) {
        const isFocused = projection.focus === node.path;
        const isConnected = !blast || blast.connectedNodes.has(node.path);
        const btn = colEl.createEl("button", {
          cls: `course-wiki-graph-node ${nodeStatusTone(node.status)}${isFocused ? " is-focused" : ""}${isConnected ? "" : " is-dimmed"}`,
          attr: { type: "button", "aria-pressed": String(isFocused), "data-path": node.path },
        });
        btn.title = node.path;
        const head = btn.createDiv({ cls: "course-wiki-graph-node-head" });
        const iconSpan = head.createSpan({ cls: "course-wiki-graph-node-icon", attr: { "aria-hidden": "true" } });
        setIcon(iconSpan, node.kind === "index" ? "book-open" : node.kind === "concept" ? "file-text" : node.kind === "missing-source" ? "alert-triangle" : "file");
        head.createSpan({ cls: "course-wiki-graph-node-label", text: node.label });

        const meta = btn.createDiv({ cls: "course-wiki-graph-node-meta" });
        meta.createSpan({ cls: `course-wiki-pill ${nodeStatusTone(node.status)}`, text: nodeStatusLabel(node.status) });
        if (node.source_changed) meta.createSpan({ cls: "course-wiki-pill is-warn", text: "Source changed" });
        if (node.page_edited) meta.createSpan({ cls: "course-wiki-pill is-info", text: "Edited" });
        if (node.broken_links > 0) meta.createSpan({ cls: "course-wiki-pill is-danger", text: `${node.broken_links} broken` });

        btn.addEventListener("click", () => {
          this.focusPath = this.focusPath === node.path ? undefined : node.path;
          this.neighborPage = 1;
          this.render();
        });
      }
    });
  }

  private renderInspector(root: HTMLElement, projection: GraphProjection, snapshot: VerifySnapshot) {
    const panel = root.createDiv({ cls: "course-wiki-panel course-wiki-graph-inspector" });
    const focused = projection.focus ? snapshot.graph.nodes.find(node => node.path === projection.focus) : undefined;
    if (this.reviewFocus !== focused?.path) {
      this.reviewFocus = focused?.path;
      this.reviewPagination = new ReviewPagination();
    }
    if (!focused) {
      panel.createDiv({
        cls: "course-wiki-muted",
        text: "Select any node to trace its upstream affected Wiki pages and downstream cited sources.",
      });
      return;
    }

    const head = panel.createDiv({ cls: "course-wiki-card-head" });
    const left = head.createDiv();
    left.createEl("h3", { text: focused.label });
    left.createDiv({ cls: "course-wiki-path", text: focused.path });

    const isSource = focused.kind === "source" || focused.kind === "missing-source";
    const course = snapshot.report.course;
    const references = snapshot.report.state_error || !this.owner.wiki.courseIds().includes(course)
      ? []
      : this.owner.wiki.citationReview(course, isSource ? { source: focused.path } : { page: focused.path }).items;
    const reviewIssues = references.filter(item => item.status !== "current");

    const actions = head.createDiv({ cls: "course-wiki-actions" });
    if (focused.kind !== "missing-source") {
      const openBtn = actions.createEl("button", { text: "Open note", cls: "mod-cta", attr: { type: "button" } });
      openBtn.addEventListener("click", () => { void this.owner.openNote(focused.path); });
    }
    addReviewPrompt(actions, panel, course, reviewIssues);
    if (this.focusPath) {
      const clearBtn = actions.createEl("button", { text: "Clear focus", attr: { type: "button" } });
      clearBtn.addEventListener("click", () => {
        this.focusPath = undefined;
        this.neighborPage = 1;
        this.render();
      });
    }

    const badges = panel.createDiv({ cls: "course-wiki-badges" });
    badges.createSpan({ cls: `course-wiki-pill ${nodeStatusTone(focused.status)}`, text: nodeStatusLabel(focused.status) });
    if (focused.role) badges.createSpan({ cls: "course-wiki-pill is-muted", text: focused.role });
    if (reviewIssues.length) {
      badges.createSpan({
        cls: "course-wiki-pill is-warn",
        text: `Needs review · ${reviewIssues.length} ${reviewIssues.length === 1 ? "citation" : "citations"}`,
      });
    }
    if (focused.source_changed) badges.createSpan({ cls: "course-wiki-pill is-warn", text: "Source changed" });
    if (focused.page_edited) badges.createSpan({ cls: "course-wiki-pill is-info", text: "Manually edited" });

    const incoming = snapshot.graph.edges.filter(edge => edge.to === focused.path);
    const outgoing = snapshot.graph.edges.filter(edge => edge.from === focused.path);
    const broken = snapshot.report.broken_links.filter(link => link.source === focused.path);

    const lists = panel.createDiv({ cls: "course-wiki-graph-relations" });
    const renderEdgeGroup = (title: string, edges: GraphEdge[], pickPath: (edge: GraphEdge) => string) => {
      const col = lists.createDiv({ cls: "course-wiki-graph-rel-col" });
      col.createEl("h4", { text: `${title} (${edges.length})` });
      if (!edges.length) {
        col.createDiv({ cls: "course-wiki-muted", text: "None" });
        return;
      }
      const ul = col.createEl("ul", { cls: "course-wiki-list" });
      for (const edge of edges) {
        const target = pickPath(edge);
        const btn = ul.createEl("li").createEl("button", {
          cls: `course-wiki-list-row ${edgeTone(edge)}`,
          text: `${target} · ${edgeLabel(edge)}`,
          attr: { type: "button" },
        });
        btn.title = target;
        btn.addEventListener("click", () => {
          this.focusPath = target;
          this.neighborPage = 1;
          this.render();
        });
      }
    };

    renderEdgeGroup("Referenced by (upstream)", incoming, edge => edge.from);
    renderEdgeGroup("Cites & links to (downstream)", outgoing, edge => edge.to);

    if (broken.length) {
      const brokenCol = lists.createDiv({ cls: "course-wiki-graph-rel-col" });
      brokenCol.createEl("h4", { text: `Broken links (${broken.length})` });
      const ul = brokenCol.createEl("ul", { cls: "course-wiki-list" });
      for (const link of broken) {
        const btn = ul.createEl("li").createEl("button", {
          cls: "course-wiki-list-row is-danger",
          text: `line ${link.line} · ${link.target}`,
          attr: { type: "button" },
        });
        btn.addEventListener("click", () => { void this.owner.openNote(link.source, link.line); });
      }
    }

    if (references.length) {
      const details = panel.createDiv({ cls: "course-wiki-graph-details" });
      details.createEl("h4", { text: `Citation details (${references.length})` });
      renderReviewList(details, this.owner, references, isSource ? "source" : "wiki", this.reviewPagination);
    }
  }
}

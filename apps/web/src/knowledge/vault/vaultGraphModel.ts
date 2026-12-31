import { KNOWLEDGE_OVERVIEW_LIMITS, type KnowledgeOverview, type KnowledgeOverviewNode } from '@extalia/platform';
import { GRAPH_GALAXY_BACKDROP, GRAPH_GALAXY_PALETTE } from './graphReferenceStyle';

/**
 * Pure logic of the whole-vault 3D graph: capping, adjacency, colour groups, degree → size and
 * glow, the modified-time filter and client-side search over the overview. No three.js here, so
 * the page shell and the tests load none of the renderer.
 */

export type ColourMode = 'folder' | 'kind' | 'tag' | 'cluster';
export const COLOUR_MODES: readonly ColourMode[] = ['folder', 'kind', 'tag', 'cluster'];
export type TimeWindow = '1d' | '1w' | '1m' | '1y' | 'all';
export const TIME_WINDOWS: readonly TimeWindow[] = ['1d', '1w', '1m', '1y', 'all'];

/** A prepared overview: nodes in a fixed order (index = instance id), undirected edge pairs and CSR adjacency. */
export interface VaultGraph {
  nodes: KnowledgeOverviewNode[];
  indexById: Map<string, number>;
  /** Edge endpoints as node indices, two per edge. */
  edges: Uint32Array;
  /** CSR adjacency: neighbours of `i` are `adjacency[offsets[i]..offsets[i + 1])`. */
  offsets: Uint32Array;
  adjacency: Uint32Array;
  /** Degree used for size and glow: the vault-wide degree, never below the edges shown. */
  degree: Uint32Array;
  maxDegree: number;
  /** Node indices by degree (most connected first), ties by title. */
  hubs: number[];
  /** Notes or edges left out (here or by the host). */
  truncated: boolean;
  totalNodes: number;
  totalEdges: number;
}

/**
 * Find structural communities with bounded deterministic local modularity moves.
 * Communities start as single notes; each pass moves notes, in canonical id order,
 * to the adjacent community with the best positive modularity gain. Isolates stay
 * distinct. Returned labels are 1-based and ordered by each community's smallest id.
 */
export function graphClusters(graph: Pick<VaultGraph, 'nodes' | 'offsets' | 'adjacency'>): Uint32Array {
  const count = graph.nodes.length;
  const order = graph.nodes.map((node, index) => index).sort((a, b) => graph.nodes[a]!.nodeId.localeCompare(graph.nodes[b]!.nodeId));
  const rank = new Int32Array(count);
  order.forEach((index, canonical) => { rank[index] = canonical; });
  const communities = rank.slice();
  const degree = new Uint32Array(count);
  let edgeTwice = 0;
  for (let i = 0; i < count; i++) {
    degree[i] = (graph.offsets[i + 1] ?? 0) - (graph.offsets[i] ?? 0);
    edgeTwice += degree[i]!;
  }
  if (edgeTwice > 0) {
    const total = new Float64Array(count);
    for (let i = 0; i < count; i++) total[i] = degree[i]!;
    const resolution = 1 / edgeTwice;
    // O(passes × edges), bounded independently of vault size.
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (const node of order) {
        const k = degree[node]!;
        if (!k) continue;
        const old = communities[node]!;
        total[old]! -= k;
        const links = new Map<number, number>();
        for (let at = graph.offsets[node] ?? 0, end = graph.offsets[node + 1] ?? 0; at < end; at++) {
          const community = communities[graph.adjacency[at]!]!;
          links.set(community, (links.get(community) ?? 0) + 1);
        }
        let best = old;
        let bestGain = (links.get(old) ?? 0) - k * total[old]! * resolution;
        for (const [community, linked] of links) {
          const gain = linked - k * total[community]! * resolution;
          if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && gain > 0 && community < best)) {
            best = community;
            bestGain = gain;
          }
        }
        communities[node] = best;
        total[best]! += k;
        if (best !== old) moved = true;
      }
      if (!moved) break;
    }
  }
  const minId = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    const community = communities[i]!;
    const id = graph.nodes[i]!.nodeId;
    const current = minId.get(community);
    if (current === undefined || id < current) minId.set(community, id);
  }
  const ordered = [...minId].sort((a, b) => a[1].localeCompare(b[1]));
  const label = new Map<number, number>(ordered.map(([community], index) => [community, index + 1]));
  return Uint32Array.from(communities, community => label.get(community)!);
}

/**
 * Cap at the overview limits (most connected notes first), drop self-links, links to notes not
 * shown and repeated pairs (an undirected line is drawn once whatever its types), and index.
 */
export function prepareVaultGraph(overview: KnowledgeOverview, limits: { nodes: number; edges: number } = KNOWLEDGE_OVERVIEW_LIMITS): VaultGraph {
  let nodes = overview.nodes;
  let truncated = overview.truncated;
  if (nodes.length > limits.nodes) {
    nodes = [...nodes].sort((a, b) => b.degree - a.degree || (a.nodeId < b.nodeId ? -1 : 1)).slice(0, limits.nodes);
    truncated = true;
  }
  const indexById = new Map<string, number>();
  nodes = nodes.filter(node => (indexById.has(node.nodeId) ? false : (indexById.set(node.nodeId, indexById.size), true)));
  const pairs: number[] = [];
  const seen = new Set<number>();
  for (const edge of overview.edges) {
    const a = indexById.get(edge.source), b = indexById.get(edge.target);
    if (a === undefined || b === undefined || a === b) continue;
    const key = Math.min(a, b) * nodes.length + Math.max(a, b);
    if (seen.has(key)) continue;
    if (pairs.length / 2 >= limits.edges) { truncated = true; break; }
    seen.add(key);
    pairs.push(a, b);
  }
  const edges = Uint32Array.from(pairs);
  const count = nodes.length;
  const local = new Uint32Array(count);
  for (const index of edges) local[index]! += 1;
  const offsets = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i]! + local[i]!;
  const adjacency = new Uint32Array(edges.length);
  const fill = offsets.slice(0, count);
  for (let e = 0; e < edges.length; e += 2) {
    const a = edges[e]!, b = edges[e + 1]!;
    adjacency[fill[a]!++] = b;
    adjacency[fill[b]!++] = a;
  }
  const degree = new Uint32Array(count);
  let maxDegree = 0;
  nodes.forEach((node, i) => { degree[i] = Math.max(Number.isFinite(node.degree) ? node.degree : 0, local[i]!); maxDegree = Math.max(maxDegree, degree[i]!); });
  const hubs = nodes.map((_, i) => i).sort((a, b) => degree[b]! - degree[a]! || nodes[a]!.title.localeCompare(nodes[b]!.title));
  return { nodes, indexById, edges, offsets, adjacency, degree, maxDegree, hubs, truncated, totalNodes: Math.max(overview.totalNodes, nodes.length), totalEdges: Math.max(overview.totalEdges, edges.length / 2) };
}

/** A node and its direct neighbours. */
export function neighbourSet(graph: Pick<VaultGraph, 'offsets' | 'adjacency'>, index: number): Set<number> {
  const set = new Set<number>([index]);
  for (let at = graph.offsets[index] ?? 0, end = graph.offsets[index + 1] ?? 0; at < end; at++) set.add(graph.adjacency[at]!);
  return set;
}

/** 0..1 connectedness on a log scale, so a few huge hubs do not flatten everyone else. */
export function degreeWeight(degree: number, maxDegree: number): number {
  if (maxDegree <= 0 || degree <= 0) return 0;
  return Math.min(1, Math.log1p(degree) / Math.log1p(maxDegree));
}

export interface NodeLook {
  /** Star core radius (world units, with a bounded screen-space drawing size). */
  radius: number;
  /** Halo sprite diameter (world units). */
  halo: number;
  /** Halo intensity 0..1. */
  glow: number;
  /** How far the core colour is lifted towards white (hubs read as hot spots). */
  lift: number;
}

/** Size and brightness from connectedness: the most connected notes are the biggest and glow the most. */
export function nodeLook(degree: number, maxDegree: number): NodeLook {
  const w = degreeWeight(degree, maxDegree);
  const radius = 1.2 + 4 * w;
  return { radius, halo: radius * (3 + 5 * w), glow: 0.16 + 0.84 * w ** 1.4, lift: 0.35 * w * w };
}

/** CSS-pixel radii survive auto-fit and device-pixel-ratio changes. */
export function minimumNodeScreenRadius(degree: number, maxDegree: number, focused: boolean, nodeSize = 1.25): number {
  const size = Math.max(.9, Math.min(1.35, Math.sqrt(Math.max(.25, nodeSize) / 1.25)));
  return (focused ? 8 : 4.5 + 2 * degreeWeight(degree, maxDegree)) * size;
}

/** Matches the billboard shader and screen-space picking, including a fully hidden zero scale. */
export function nodeScreenRadius(worldRadius: number, pixelsPerWorldUnit: number, minimum: number): number {
  if (!(worldRadius > 0) || !(pixelsPerWorldUnit > 0)) return 0;
  return Math.max(minimum, Math.min(Math.max(12, minimum * 1.8), worldRadius * pixelsPerWorldUnit));
}

/** Curated for the graph's near-black stage: saturated but not neon, distinct in hue and lightness. */
export const GRAPH_PALETTE = GRAPH_GALAXY_PALETTE;
/** Groups beyond the palette share a quiet slate. */
export const GRAPH_OTHER_COLOUR = '#8a94ab';
export const GRAPH_BACKGROUND = GRAPH_GALAXY_BACKDROP;

export interface ColourGroup { key: string; colour: string; count: number }
export interface ColourAssignment {
  /** Palette colour per node (hex). */
  colours: string[];
  /** Groups shown in the legend (largest first), then `other` when some share the slate. */
  legend: ColourGroup[];
  other: number;
  /** Original group key per node when groups reuse colors, as in structural cluster mode. */
  keys?: readonly string[];
}

/** The group a note belongs to in a colour mode. `''` is the vault root / no kind / untagged. */
export function groupKey(node: KnowledgeOverviewNode, mode: ColourMode, tagCounts?: ReadonlyMap<string, number>, clusterKey = '1'): string {
  if (mode === 'folder') return node.folder;
  if (mode === 'kind') return node.kind ?? '';
  if (mode === 'cluster') return clusterKey;
  if (!node.tags.length) return '';
  // A note with several tags joins the most common one, so groups stay few and meaningful.
  return [...node.tags].sort((a, b) => (tagCounts?.get(b) ?? 0) - (tagCounts?.get(a) ?? 0) || a.localeCompare(b))[0]!;
}

/** Colour by folder, kind or tag: the largest groups take the palette in order (stable for the same vault). */
export function assignColours(nodes: readonly KnowledgeOverviewNode[], mode: ColourMode, graph?: VaultGraph): ColourAssignment {
  const tagCounts = new Map<string, number>();
  if (mode === 'tag') for (const node of nodes) for (const tag of node.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  const clusters = mode === 'cluster' && graph ? graphClusters(graph) : undefined;
  const keys = nodes.map((node, index) => groupKey(node, mode, tagCounts, clusters && index < clusters.length ? String(clusters[index]) : '1'));
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const ordered = [...counts].sort((a, b) => mode === 'cluster'
    ? b[1] - a[1] || Number(a[0]) - Number(b[0])
    : b[1] - a[1] || a[0].localeCompare(b[0]));
  const colourOf = new Map<string, string>();
  ordered.forEach(([key], index) => colourOf.set(key, mode === 'cluster'
    ? GRAPH_PALETTE[(Number(key) - 1) % GRAPH_PALETTE.length]!
    : GRAPH_PALETTE[index] ?? GRAPH_OTHER_COLOUR));
  const legend = ordered.slice(0, GRAPH_PALETTE.length).map(([key, count]) => ({ key, colour: colourOf.get(key)!, count }));
  const other = ordered.slice(GRAPH_PALETTE.length).reduce((sum, [, count]) => sum + count, 0);
  return { colours: keys.map(key => colourOf.get(key)!), legend, other, ...(mode === 'cluster' ? { keys } : {}) };
}

/** sRGB 0..1 channels of `#rrggbb`. */
export function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

/** Each end of a line takes mostly its own note's colour with some of the other end's, dimmed to a faint web. */
export function edgeEndColour(own: readonly number[], other: readonly number[], intensity: number): [number, number, number] {
  return [0, 1, 2].map(c => (0.7 * own[c]! + 0.3 * other[c]!) * intensity) as [number, number, number];
}

const DAY = 86_400_000;
const WINDOW_MS: Record<Exclude<TimeWindow, 'all'>, number> = { '1d': DAY, '1w': 7 * DAY, '1m': 30 * DAY, '1y': 365 * DAY };

/** Oldest modification time a window keeps, or `null` for all. */
export function timeCutoff(window: TimeWindow, now: number): number | null {
  return window === 'all' ? null : now - WINDOW_MS[window];
}

/** 1 for notes modified inside the window (unknown dates stay visible only under All). */
export function timeMask(nodes: readonly KnowledgeOverviewNode[], window: TimeWindow, now: number): Uint8Array {
  const cutoff = timeCutoff(window, now);
  return Uint8Array.from(nodes, node => {
    if (cutoff === null) return 1;
    const at = Date.parse(node.modifiedAt);
    return Number.isFinite(at) && at >= cutoff ? 1 : 0;
  });
}

const fold = (text: string): string => text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

/**
 * Client-side search over the overview (titles, tags, paths): every term must match somewhere.
 * Title prefix > word start in the title > anywhere in the title > tag > path; then connectedness.
 */
export function rankSearch(graph: Pick<VaultGraph, 'nodes' | 'degree'>, query: string, limit = 20, mask?: Uint8Array): number[] {
  const whole = fold(query.trim());
  const terms = whole.split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) return [];
  const scored: { index: number; score: number }[] = [];
  graph.nodes.forEach((node, index) => {
    if (mask && !mask[index]) return;
    const title = fold(node.title), path = fold(node.path), tags = node.tags.map(fold);
    let score = 0;
    for (const term of terms) {
      const s = title.startsWith(term) ? 6
        : title.split(/[\s\-_/.()[\]]+/).some(word => word.startsWith(term)) ? 4
          : title.includes(term) ? 3
            : tags.some(tag => tag === term) ? 3
              : tags.some(tag => tag.startsWith(term)) ? 2
                : path.includes(term) ? 1 : 0;
      if (!s) return;
      score += s;
    }
    if (title === whole) score += 10;
    scored.push({ index, score: score + 0.25 * Math.log1p(graph.degree[index] ?? 0) });
  });
  scored.sort((a, b) => b.score - a.score || graph.nodes[a.index]!.title.localeCompare(graph.nodes[b.index]!.title));
  return scored.slice(0, limit).map(item => item.index);
}

/** The notes that get a label: hovered, selected and the active search result first, then the top hubs still shown. */
export function labelCandidates(graph: Pick<VaultGraph, 'hubs'>, mask: Uint8Array, focus: readonly (number | null | undefined)[], hubCount: number): number[] {
  const out: number[] = [];
  for (const index of focus) if (index !== null && index !== undefined && mask[index] && !out.includes(index)) out.push(index);
  let hubs = 0;
  for (const index of graph.hubs) {
    if (hubs >= hubCount) break;
    if (!mask[index]) continue;
    hubs++;
    if (!out.includes(index)) out.push(index);
  }
  return out;
}

/** Interaction context precedes overview hubs; candidates remain bounded before projection. */
export function readableLabelCandidates(graph: VaultGraph, mask: Uint8Array, focus: readonly (number | null | undefined)[], showContext: boolean, limit = 192): number[] {
  const out = labelCandidates(graph, mask, focus, 0);
  if (!showContext) return out;
  const neighbours = new Set<number>();
  for (const index of out) for (const neighbour of neighbourSet(graph, index)) if (mask[neighbour]) neighbours.add(neighbour);
  const ordered = [...neighbours].sort((a, b) => graph.degree[b]! - graph.degree[a]! || graph.nodes[a]!.nodeId.localeCompare(graph.nodes[b]!.nodeId));
  const included = new Set(out);
  for (const index of [...ordered, ...graph.hubs]) {
    if (out.length >= limit) break;
    if (mask[index] && !included.has(index)) { included.add(index); out.push(index); }
  }
  return out;
}

export interface GraphLabelCandidate {
  index: number; x: number; y: number; width: number; height: number; radius: number;
  priority: 'focus' | 'neighbor' | 'context';
}
export interface PlacedGraphLabel extends GraphLabelCandidate { left: number; top: number }

/** The toolbar wraps with the browser media query even on a wide graph stage. */
export function graphViewportInsets(width: number, viewportWidth = Infinity): { top: number; bottom: number } {
  return { top: width < 600 ? 132 : viewportWidth <= 1000 ? 110 : 64, bottom: 54 };
}

/** Deterministic bounded screen-space placement; overview labels never collide or cross the viewport. */
export function placeGraphLabels(candidates: readonly GraphLabelCandidate[], viewport: { width: number; height: number }, limit: number,
  insets: { top?: number; bottom?: number; left?: number; right?: number } = {}): PlacedGraphLabel[] {
  const placed: PlacedGraphLabel[] = [];
  const leftInset = Math.max(8, insets.left ?? 8), rightInset = Math.max(8, insets.right ?? 8);
  const topInset = Math.max(8, insets.top ?? 8), bottomInset = Math.max(8, insets.bottom ?? 8);
  const rank = { focus: 0, neighbor: 1, context: 2 };
  const ordered = candidates.map((candidate, order) => ({ candidate, order }))
    .sort((a, b) => rank[a.candidate.priority] - rank[b.candidate.priority] || a.order - b.order);
  // Reserve screen space for the pulse even after it settles. A short, stable list
  // avoids scanning the whole vault for every label while the camera is moving.
  const protectedNodes = ordered.slice(0, 32).filter(({ candidate }) => candidate.priority !== 'context');
  for (const { candidate } of ordered) {
    if (placed.length >= limit) break;
    const { x, y, radius, height } = candidate;
    const width = Math.min(candidate.width, viewport.width - leftInset - rightInset);
    if (!(width > 0) || x < 0 || y < 0 || x > viewport.width || y > viewport.height) continue;
    const gap = radius + 6;
    const anchors = [[x - width / 2, y + gap], [x + gap, y - height / 2], [x - gap - width, y - height / 2],
      [x - width / 2, y - gap - height], [x + gap, y + gap], [x - gap - width, y - gap - height],
      [x - width / 2, y + gap + height + 4], [x - width / 2, y - gap - height * 2 - 4]];
    // A close cluster can fill the first row on every side. Try the
    // remaining diagonals and one more row before covering a receiving node.
    if (candidate.priority === 'focus') anchors.push(
      [x - gap - width, y + gap], [x + gap, y - gap - height],
      [x - width / 2, y + gap + 2 * (height + 4)], [x - width / 2, y - gap - 3 * height - 8],
    );
    let fallback: PlacedGraphLabel | undefined;
    for (const [anchorX, anchorY] of anchors) {
      const left = Math.max(leftInset, Math.min(viewport.width - width - rightInset, anchorX!));
      const top = Math.max(topInset, Math.min(viewport.height - height - bottomInset, anchorY!));
      if (height > viewport.height - topInset - bottomInset) continue;
      if (placed.some(box => left < box.left + box.width + 4 && left + width + 4 > box.left
        && top < box.top + box.height + 4 && top + height + 4 > box.top)) continue;
      const coversNode = protectedNodes.some(({ candidate: node }) => {
        const gap = node.radius + 4;
        return left < node.x + gap && left + width > node.x - gap && top < node.y + gap && top + height > node.y - gap;
      });
      if (coversNode) {
        if (candidate.priority === 'focus') fallback ??= { ...candidate, width, left, top };
        continue;
      }
      fallback = { ...candidate, width, left, top };
      break;
    }
    if (fallback) placed.push(fallback);
  }
  return placed;
}

/** Steps the quality tier on measured frame rate: two slow windows step down, five smooth ones step back up. */
export interface QualityState { tier: number; slow: number; fast: number }
export const QUALITY_TIERS = [
  { haloScale: 1, hubLabels: 48 },
  { haloScale: 0.7, hubLabels: 32 },
  { haloScale: 0.45, hubLabels: 16 },
] as const;
export function updateQuality(state: QualityState, fps: number): QualityState {
  const slow = fps < 45 ? state.slow + 1 : 0;
  const fast = fps >= 57 ? state.fast + 1 : 0;
  if (slow >= 2 && state.tier < QUALITY_TIERS.length - 1) return { tier: state.tier + 1, slow: 0, fast: 0 };
  if (fast >= 5 && state.tier > 0) return { tier: state.tier - 1, slow: 0, fast: 0 };
  return { tier: state.tier, slow, fast };
}

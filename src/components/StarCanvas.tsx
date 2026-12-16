"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MapNode, MapEdge, NodeStatus, Spec, EdgeKind } from "@/lib/types";
import { isLabel, isSideEdge, roleOf } from "@/lib/types";
import { ICON_PRESETS, STATUS_META, resolveIcon } from "@/lib/presets";

/* ============================================================= */
/*  Constellation canvas.                                        */
/*                                                               */
/*  Every icon stays where you dragged it, and that spot is     */
/*  saved. Middle-drag draws a box to select several and drag   */
/*  them together. Right-click sets size, border, and a habit H.*/
/*  Shift-drag draws a line. Snap builds a star you can undo.   */
/* ============================================================= */

const SYNTH = "__star_center__";

const MIN_SCALE = 0.08;
const MAX_SCALE = 2.4;
const MIN_ICON = 0.55;
const MAX_ICON = 2.4;

const BORDER_SWATCHES = [
  "#8f9bb0",
  "#f4d97b",
  "#3fe36a",
  "#4aa8f0",
  "#c874e0",
  "#e05a4f",
  "#f2f2f2",
  "#141414",
];

function iconScale(n: { scale?: number } | undefined): number {
  const s = n?.scale;
  if (typeof s !== "number" || !Number.isFinite(s)) return 1;
  return Math.max(MIN_ICON, Math.min(MAX_ICON, s));
}

function glowOf(color: string): string {
  const h = color.trim().replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return "rgba(255,255,255,0.4)";
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, 0.55)`;
}

const RING0 = 240; // minimum radius of the first ring
const MIN_STEP = 156; // minimum centre-to-centre step down a branch
const NODE_GAP = 28; // clear pixels between neighbouring discs
const WEDGE_PAD = 0.86; // keep gaps between category sectors
const INNER_PAD = 0.08; // keep gaps between sibling sub-branches

/** Distance from the origin where a disc of radius `nodeR` fits inside an angle. */
function wedgeRadius(nodeR: number, theta: number): number {
  const half = Math.min(Math.PI / 2, Math.max(1e-3, Math.abs(theta) / 2));
  return (nodeR + NODE_GAP) / Math.sin(half);
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

type View = { x: number; y: number; scale: number };

type Placed = {
  id: string;
  depth: number;
  x: number;
  y: number;
  r: number;
};

const STATUS_RING: NodeStatus[] = [
  "goal",
  "done",
  "progress",
  "special",
  "neutral",
];

/** A short label for the hover tooltip's status pip. */
const STATUS_HINT: Record<NodeStatus, string> = {
  goal: "My goal",
  done: "Done",
  progress: "Used to",
  special: "Special",
  neutral: "Not started",
};

function hashIndex(id: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) >>> 0;
  }
  return h % mod;
}

type Props = {
  nodes: MapNode[];
  edges: MapEdge[];
  specs: Spec[];
  /** Title for the synthetic centre when several branches share the sky. */
  title: string;
  /**
   * Keep the synthetic hub (Everything, Goals) even when only one branch
   * is still attached. Cutting spokes must not crown another icon.
   */
  anchorHub?: boolean;
  /** Show every node's name under it rather than only on hover. */
  showLabels?: boolean;
  onEditNode: (id: string) => void;
  onCreateLinked: (from: string, x: number, y: number, kind?: EdgeKind) => void;
  /** Drag from the parent icon onto the icon that should hang under it. */
  onConnect: (from: string, to: string) => void;
  /** Cut the spoke into this icon and leave it floating at x, y. */
  onCut: (childId: string, x: number, y: number) => void;
  /** Save dragged icons. One entry moves one icon; several move a selection. */
  onMoveNodes: (spots: { id: string; x: number; y: number }[]) => void;
  /** Size, border colour, habit mark, and status for one icon or a selection. */
  onUpdateNodes: (ids: string[], recipe: (n: MapNode) => Partial<MapNode>) => void;
  /** Write a snapped layout onto the icons. The page keeps an undo copy. */
  onApplyPositions?: (spots: { id: string; x: number; y: number }[]) => void;
  canUndo?: boolean;
  onUndo?: () => void;
  onDeleteEdge: (id: string) => void;
  onDeleteNode: (id: string) => void;
  /** Bumped by the page when the view changes, so we re-frame the sky. */
  viewEpoch?: number;
};

export default function StarCanvas({
  nodes,
  edges,
  specs,
  title,
  anchorHub = false,
  showLabels = false,
  onEditNode,
  onCreateLinked,
  onConnect,
  onCut,
  onMoveNodes,
  onUpdateNodes,
  onApplyPositions,
  canUndo = false,
  onUndo,
  onDeleteEdge,
  onDeleteNode,
  viewEpoch = 0,
}: Props) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [panning, setPanning] = useState(false);
  const pan = useRef<{
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    moved: boolean;
  } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** Categories whose in-between steps are hidden so their goals hang on directly. */
  const [goalFocus, setGoalFocus] = useState<Set<string>>(() => new Set());
  const [hover, setHover] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<{
    childId: string;
    x: number;
    y: number;
  } | null>(null);
  const [link, setLink] = useState<{ from: string; x: number; y: number } | null>(
    null
  );
  const [dropId, setDropId] = useState<string | null>(null);
  const clickTimer = useRef<number | null>(null);
  const dragFrom = useRef<string | null>(null);
  const suppressClick = useRef(false);

  const nodeById = useMemo(
    () => new Map(nodes.map((n) => [n.id, n])),
    [nodes]
  );
  const specById = useMemo(
    () => new Map(specs.map((s) => [s.id, s])),
    [specs]
  );
  const specOrder = useMemo(() => {
    const m = new Map<string, number>();
    specs.forEach((s, i) => m.set(s.id, i));
    return m;
  }, [specs]);

  /* ---------------- build the hierarchy ---------------- */
  const { childrenOf, center, centerChildren } = useMemo(() => {
    const present = new Set(nodes.map((n) => n.id));
    const childrenOf = new Map<string, string[]>();
    const hasParent = new Set<string>();
    for (const e of edges) {
      if (isSideEdge(e)) continue;
      if (!present.has(e.from) || !present.has(e.to)) continue;
      if (!childrenOf.has(e.from)) childrenOf.set(e.from, []);
      childrenOf.get(e.from)!.push(e.to);
      hasParent.add(e.to);
    }
    const roots = nodes.filter((n) => !hasParent.has(n.id) && !n.detached);
    roots.sort((a, b) => {
      const sa = specOrder.get(a.specId ?? "") ?? 99;
      const sb = specOrder.get(b.specId ?? "") ?? 99;
      if (sa !== sb) return sa - sb;
      if (a.y !== b.y) return a.y - b.y;
      return (a.title || "").localeCompare(b.title || "");
    });
    // One real root is the centre only on a single-tree tab. On Everything
    // (and the goals boards) the hub stays put when branches are cut loose.
    const center =
      anchorHub || roots.length !== 1 ? SYNTH : roots[0]!.id;
    const centerChildren =
      center === SYNTH ? roots.map((r) => r.id) : childrenOf.get(center) ?? [];
    return { childrenOf, center, centerChildren };
  }, [nodes, edges, specOrder, anchorHub]);

  const synthetic = center === SYNTH;

  // When a synthetic centre's branches all belong to one specialization
  // (e.g. a single-spec tab), wear that spec's icon instead of the crest.
  const synthSpec = useMemo(() => {
    if (!synthetic) return undefined;
    const ids = new Set<string>();
    for (const n of nodes) {
      if (n.specId) ids.add(n.specId);
    }
    if (ids.size !== 1) return undefined;
    return specById.get([...ids][0]!);
  }, [synthetic, nodes, specById]);

  /* Reset the expansion state (back to a plain star) whenever the sky
     itself changes — a new specialization, mode, or goals board. */
  const lastCenter = useRef<string | null>(null);
  useEffect(() => {
    if (lastCenter.current === center) return;
    lastCenter.current = center;
    // Cutting a line can change which node counts as the centre. Leave the
    // picture alone — the freed icon just stays where it was.
    if (floatedRef.current) return;
    setExpanded(new Set());
    setGoalFocus(new Set());
    setCtxMenu(null);
    setHover(null);
  }, [center]);

  /** Goals hiding under each first-ring category. Used only by Snap. */
  const goalsByCategory = useMemo(() => {
    const goalsByCategory = new Map<string, string[]>();
    const goalsUnder = (categoryId: string): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      const walk = (id: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        for (const kid of childrenOf.get(id) ?? []) {
          if (seen.has(kid)) continue;
          const node = nodeById.get(kid);
          if (node?.status === "goal") out.push(kid);
          walk(kid);
        }
      };
      walk(categoryId);
      return out;
    };
    for (const id of centerChildren) goalsByCategory.set(id, goalsUnder(id));
    return goalsByCategory;
  }, [childrenOf, centerChildren, nodeById]);

  const isExpanded = useCallback(
    (id: string) => id === center || expanded.has(id),
    [center, expanded]
  );

  /** While computing a snap, every child is laid out, not only open ones. */
  const forceOpenRef = useRef(false);

  const visibleChildren = useCallback(
    (id: string): string[] => {
      if (forceOpenRef.current) {
        if (id === center && synthetic) return centerChildren;
        return (childrenOf.get(id) ?? []).filter((c) => nodeById.has(c));
      }
      if (goalFocus.has(id)) return goalsByCategory.get(id) ?? [];
      if (!isExpanded(id)) return [];
      if (id === center && synthetic) return centerChildren;
      return (childrenOf.get(id) ?? []).filter((c) => nodeById.has(c));
    },
    [
      goalFocus,
      goalsByCategory,
      isExpanded,
      center,
      synthetic,
      centerChildren,
      childrenOf,
      nodeById,
    ]
  );

  /* ---------------- radial layout ---------------- */
  const prevDetachedRef = useRef<Set<string>>(new Set());
  const prevEdgesRef = useRef<Set<string> | null>(null);
  const prevStructureRef = useRef("");
  const prevLayoutRef = useRef<{
    placed: Map<string, Placed>;
    parentOf: Map<string, string>;
    bounds: { minX: number; minY: number; maxX: number; maxY: number };
    layoutCenter: string;
  } | null>(null);
  /** A cut should leave icons where they are and must not refit the camera. */
  const floatedRef = useRef(false);
  /** After a new link, frame that parent and child instead of the whole sky. */
  const focusRef = useRef<{ parent: string; child: string } | null>(null);
  const prevParentOfRef = useRef<Map<string, string> | null>(null);

  const arrangeTree = useCallback((mode: "free" | "radial") => {
    if (mode === "free") {
      const radiusOfFree = (id: string): number => {
        const node = nodeById.get(id);
        const role = node ? roleOf(node) : "item";
        const base =
          role === "group" ? 40 : role === "subgroup" ? 37 : role === "set" ? 33 : 32;
        return base * iconScale(node);
      };
      const placed = new Map<string, Placed>();
      const parentOf = new Map<string, string>();
      for (const e of edges) {
        if (isSideEdge(e)) continue;
        if (!nodeById.has(e.from) || !nodeById.has(e.to)) continue;
        parentOf.set(e.to, e.from);
      }
      for (const n of nodes) {
        placed.set(n.id, {
          id: n.id,
          depth: 0,
          x: n.x,
          y: n.y,
          r: radiusOfFree(n.id),
        });
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      placed.forEach((p) => {
        minX = Math.min(minX, p.x - p.r);
        minY = Math.min(minY, p.y - p.r);
        maxX = Math.max(maxX, p.x + p.r);
        maxY = Math.max(maxY, p.y + p.r);
      });
      if (!Number.isFinite(minX)) {
        minX = -60;
        minY = -60;
        maxX = 60;
        maxY = 60;
      }
      return {
        placed,
        parentOf,
        bounds: { minX, minY, maxX, maxY },
        layoutCenter: "",
      };
    }
    const edgeIds = new Set(
      edges
        .filter((e) => !isSideEdge(e))
        .map((e) => `${e.from}->${e.to}`)
    );
    const prevEdges = prevEdgesRef.current;
    const detachedNow = new Set(
      nodes.filter((n) => n.detached).map((n) => n.id)
    );
    const newlyDetached = [...detachedNow].filter(
      (id) => !prevDetachedRef.current.has(id)
    );
    const onlyCut =
      prevEdges != null &&
      prevLayoutRef.current != null &&
      edgeIds.size < prevEdges.size &&
      [...edgeIds].every((id) => prevEdges.has(id));
    const structureKey = `${[...expanded].sort().join(",")}|${[...goalFocus].sort().join(",")}`;
    const freeze =
      prevLayoutRef.current != null && (onlyCut || newlyDetached.length > 0);
    prevEdgesRef.current = edgeIds;
    prevDetachedRef.current = detachedNow;
    if (freeze && prevLayoutRef.current) {
      floatedRef.current = true;
      prevStructureRef.current = structureKey;
      const kept = new Map(prevLayoutRef.current.parentOf);
      for (const [child, parent] of kept) {
        if (newlyDetached.includes(child)) {
          kept.delete(child);
          continue;
        }
        if (parent === SYNTH) continue;
        if (!edgeIds.has(`${parent}->${child}`)) kept.delete(child);
      }
      const still = new Map(prevLayoutRef.current.placed);
      for (const id of still.keys()) {
        if (id !== SYNTH && !nodeById.has(id)) still.delete(id);
      }
      const frozen = {
        placed: still,
        parentOf: kept,
        bounds: prevLayoutRef.current.bounds,
        layoutCenter: prevLayoutRef.current.layoutCenter,
      };
      prevLayoutRef.current = frozen;
      return frozen;
    }
    floatedRef.current = false;
    const sameEdges =
      prevEdges != null &&
      edgeIds.size === prevEdges.size &&
      [...edgeIds].every((id) => prevEdges.has(id));
    const sameStructure = prevStructureRef.current === structureKey;
    prevStructureRef.current = structureKey;
    if (
      sameEdges &&
      sameStructure &&
      prevLayoutRef.current &&
      detachedNow.size > 0
    ) {
      floatedRef.current = true;
      const prev = prevLayoutRef.current;
      const nudged = new Map(prev.placed);
      for (const n of nodes) {
        if (!n.detached) continue;
        const old = nudged.get(n.id);
        if (!old) continue;
        const dx = n.x - old.x;
        const dy = n.y - old.y;
        if (dx === 0 && dy === 0) continue;
        const stack = [n.id];
        const seen = new Set<string>();
        while (stack.length) {
          const id = stack.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const spot = nudged.get(id);
          if (spot) nudged.set(id, { ...spot, x: spot.x + dx, y: spot.y + dy });
          for (const kid of childrenOf.get(id) ?? []) {
            if (!nodeById.get(kid)?.detached) stack.push(kid);
          }
        }
      }
      const moved = { ...prev, placed: nudged };
      prevLayoutRef.current = moved;
      return moved;
    }
    floatedRef.current = false;
    const placed = new Map<string, Placed>();
    const parentOf = new Map<string, string>();

    if (nodes.length === 0 && !synthetic) {
      const empty = {
        placed,
        parentOf,
        bounds: { minX: -1, minY: -1, maxX: 1, maxY: 1 },
        layoutCenter: center,
      };
      prevLayoutRef.current = empty;
      return empty;
    }

    const radiusOf = (id: string, isCentre: boolean): number => {
      if (isCentre) return synthetic ? 54 : 48;
      const node = nodeById.get(id);
      const role = node ? roleOf(node) : "item";
      const base =
        role === "group" ? 40 : role === "subgroup" ? 37 : role === "set" ? 33 : 32;
      return base * iconScale(node);
    };

    const weightMemo = new Map<string, number>();
    const leafWeight = (id: string, stack: Set<string>): number => {
      const cached = weightMemo.get(id);
      if (cached != null) return cached;
      if (stack.has(id)) return 1;
      stack.add(id);
      const kids = visibleChildren(id);
      let w = 1;
      if (kids.length > 0) {
        w = 0;
        for (const k of kids) w += leafWeight(k, stack);
        if (w < 1) w = 1;
      }
      stack.delete(id);
      weightMemo.set(id, w);
      return w;
    };

    const place = (id: string, depth: number, a0: number, a1: number, minR: number) => {
      if (placed.has(id)) return;
      const theta = Math.max(1e-3, a1 - a0);
      const ang = (a0 + a1) / 2;
      const rNode = radiusOf(id, false);
      const rad = Math.max(minR, wedgeRadius(rNode, theta));
      placed.set(id, {
        id,
        depth,
        x: Math.cos(ang) * rad,
        y: Math.sin(ang) * rad,
        r: rNode,
      });
      const kids = visibleChildren(id);
      if (kids.length === 0) return;
      const weights = kids.map((k) => leafWeight(k, new Set()));
      let total = 0;
      for (const w of weights) total += w;
      if (total <= 0) total = kids.length || 1;
      const padA = theta * INNER_PAD;
      let lo = a0 + padA;
      let hi = a1 - padA;
      if (hi <= lo) {
        lo = a0;
        hi = a1;
      }
      const inner = hi - lo;
      let a = lo;
      kids.forEach((k, i) => {
        const span = inner * (weights[i]! / total);
        const childR = radiusOf(k, false);
        parentOf.set(k, id);
        place(
          k,
          depth + 1,
          a,
          a + span,
          rad + Math.max(MIN_STEP, rNode + childR + NODE_GAP)
        );
        a += span;
      });
    };

    // Centre sits at the origin. Each icon then sits far enough out that
    // its disc fits in its own wedge, so open branches no longer stack.
    placed.set(center, { id: center, depth: 0, x: 0, y: 0, r: radiusOf(center, true) });
    const cks = centerChildren.filter((c) => nodeById.has(c));
    if (cks.length > 0) {
      const centreR = radiusOf(center, true);
      const sweep = (Math.PI * 2) / cks.length;
      const half = sweep * 0.5 * WEDGE_PAD;
      let ring = RING0;
      for (const k of cks) {
        ring = Math.max(ring, centreR + radiusOf(k, false) + NODE_GAP);
        ring = Math.max(ring, wedgeRadius(radiusOf(k, false), half * 2));
      }
      cks.forEach((k, i) => {
        const mid = -Math.PI / 2 + (i + 0.5) * sweep;
        parentOf.set(k, center);
        place(k, 1, mid - half, mid + half, ring);
      });
    }

    const floatingIds = new Set<string>();
    const placeFloat = (id: string, x: number, y: number) => {
      if (placed.has(id)) return;
      floatingIds.add(id);
      const rNode = radiusOf(id, false);
      placed.set(id, {
        id,
        depth: 1,
        x,
        y,
        r: rNode,
      });
      if (!isExpanded(id)) return;
      const kids = (childrenOf.get(id) ?? []).filter((kid) => {
        const child = nodeById.get(kid);
        return child && !child.detached;
      });
      if (kids.length === 0) return;
      let maxChild = 0;
      for (const kid of kids) maxChild = Math.max(maxChild, radiusOf(kid, false));
      const orbit = Math.max(
        rNode + maxChild + NODE_GAP + 36,
        (kids.length * (maxChild * 2 + NODE_GAP)) / (2 * Math.PI)
      );
      kids.forEach((kid, i) => {
        const ang = -Math.PI / 2 + ((i + 0.5) / kids.length) * Math.PI * 2;
        parentOf.set(kid, id);
        placeFloat(
          kid,
          x + Math.cos(ang) * orbit,
          y + Math.sin(ang) * orbit
        );
      });
    };
    for (const n of nodes) {
      if (!n.detached || placed.has(n.id)) continue;
      placeFloat(n.id, n.x, n.y);
    }

    // Catch anything the wedges still left touching — a free icon parked
    // on the star, or two branches that grew into each other.
    const spots = [...placed.values()];
    for (let iter = 0; iter < 32; iter++) {
      let moved = false;
      for (let i = 0; i < spots.length; i++) {
        for (let j = i + 1; j < spots.length; j++) {
          const a = spots[i]!;
          const b = spots[j]!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy) || 0.01;
          const min = a.r + b.r + NODE_GAP;
          if (dist >= min) continue;
          const overlap = min - dist;
          const ux = dx / dist;
          const uy = dy / dist;
          const aLocked = a.id === center;
          const bLocked = b.id === center;
          const aFloat = floatingIds.has(a.id);
          const bFloat = floatingIds.has(b.id);
          if (aLocked && bLocked) continue;
          if (aLocked || (bFloat && !aFloat)) {
            b.x += ux * overlap;
            b.y += uy * overlap;
          } else if (bLocked || (aFloat && !bFloat)) {
            a.x -= ux * overlap;
            a.y -= uy * overlap;
          } else {
            a.x -= ux * (overlap / 2);
            a.y -= uy * (overlap / 2);
            b.x += ux * (overlap / 2);
            b.y += uy * (overlap / 2);
          }
          moved = true;
        }
      }
      if (!moved) break;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    placed.forEach((p) => {
      minX = Math.min(minX, p.x - p.r);
      minY = Math.min(minY, p.y - p.r);
      maxX = Math.max(maxX, p.x + p.r);
      maxY = Math.max(maxY, p.y + p.r);
    });
    if (!Number.isFinite(minX)) {
      minX = -60;
      minY = -60;
      maxX = 60;
      maxY = 60;
    }
    const fresh = {
      placed,
      parentOf,
      bounds: { minX, minY, maxX, maxY },
      layoutCenter: center,
    };
    prevLayoutRef.current = fresh;
    return fresh;
  }, [edges, nodes, synthetic, center, centerChildren, visibleChildren, nodeById, childrenOf, expanded, goalFocus]);

  const { placed, parentOf, bounds, layoutCenter } = useMemo(
    () => arrangeTree("free"),
    [arrangeTree]
  );

  function snapLayout() {
    forceOpenRef.current = true;
    let laid: ReturnType<typeof arrangeTree>;
    try {
      laid = arrangeTree("radial");
    } finally {
      forceOpenRef.current = false;
    }
    const spots: { id: string; x: number; y: number }[] = [];
    laid.placed.forEach((p) => {
      if (p.id === SYNTH) return;
      spots.push({ id: p.id, x: p.x, y: p.y });
    });
    onApplyPositions?.(spots);
  }

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const boardKey = nodes.map((n) => n.id).join("\0");
  useEffect(() => {
    setSelected(new Set());
  }, [boardKey]);
  const [marquee, setMarquee] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);
  const marqueeRef = useRef<{
    sx: number;
    sy: number;
    x: number;
    y: number;
    moved: boolean;
    base: string[];
  } | null>(null);
  const [floatDrag, setFloatDrag] = useState<{
    members: { id: string; x: number; y: number }[];
  } | null>(null);
  const floatDragRef = useRef<{
    sx: number;
    sy: number;
    moved: boolean;
    members: { id: string; ox: number; oy: number; x: number; y: number }[];
  } | null>(null);
  const linkGesture = useRef<{
    id: string;
    sx: number;
    sy: number;
    active: boolean;
  } | null>(null);
  const onMoveNodesRef = useRef(onMoveNodes);
  const onConnectRef = useRef(onConnect);
  onMoveNodesRef.current = onMoveNodes;
  onConnectRef.current = onConnect;

  const viewPlaced = useMemo(() => {
    if (!floatDrag) return placed;
    const next = new Map(placed);
    for (const m of floatDrag.members) {
      const origin = next.get(m.id);
      if (origin) next.set(m.id, { ...origin, x: m.x, y: m.y });
    }
    return next;
  }, [placed, floatDrag]);

  const placedRef = useRef(viewPlaced);
  placedRef.current = viewPlaced;

  function clientToWorld(clientX: number, clientY: number) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const v = viewRef.current;
    return {
      x: (clientX - rect.left - v.x) / v.scale,
      y: (clientY - rect.top - v.y) / v.scale,
    };
  }

  function hitAt(wx: number, wy: number, skip?: string): string | null {
    let best: string | null = null;
    let bestD = Infinity;
    placedRef.current.forEach((p) => {
      if (p.id === skip || p.id === SYNTH) return;
      const d = Math.hypot(wx - p.x, wy - p.y);
      if (d <= p.r + 12 && d < bestD) {
        best = p.id;
        bestD = d;
      }
    });
    return best;
  }

  function clearDrag() {
    dragFrom.current = null;
    setLink(null);
    setDropId(null);
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 80);
  }

  /* ---------------- view framing ---------------- */
  const fit = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    const w = bounds.maxX - bounds.minX;
    const h = bounds.maxY - bounds.minY;
    if (w <= 0 || h <= 0) return;
    const pad = 80;
    const scale = clamp(
      Math.min((cw - pad * 2) / w, (ch - pad * 2) / h),
      MIN_SCALE,
      1.2
    );
    const x = cw / 2 - ((bounds.minX + bounds.maxX) / 2) * scale;
    const y = ch / 2 - ((bounds.minY + bounds.maxY) / 2) * scale;
    setView({ x, y, scale });
  }, [bounds]);

  // Re-frame only when the sky itself changes (new view / first paint) —
  // never on a mere expand, so the user keeps their place. A fresh link
  // is the exception: after the star lays out again, look at that link.
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const framedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = `${center}:${viewEpoch}`;
    const reqNow = focusRef.current;
    const prevParent = reqNow
      ? prevParentOfRef.current?.get(reqNow.child)
      : undefined;
    if (framedFor.current === key && !reqNow) {
      prevParentOfRef.current = parentOf;
      return;
    }
    // Set the guard inside the frame (not synchronously) so React Strict
    // Mode's mount/cleanup/mount cycle can't leave us guarded but unframed.
    // Snapshot the previous parent before this frame, and only store the
    // new one inside the frame — a strict-mode replay must still see the
    // old parent so the new link is recognised.
    const raf = requestAnimationFrame(() => {
      prevParentOfRef.current = parentOf;
      const req = focusRef.current;
      if (req) {
        const parent = placed.get(req.parent);
        const child = placed.get(req.child);
        const landed = parentOf.get(req.child) === req.parent;
        const changed = prevParent !== req.parent;
        focusRef.current = null;
        if (parent && child && landed && changed) {
          const canvas = canvasRef.current;
          if (canvas) {
            const margin = 120;
            const minX = Math.min(parent.x - parent.r, child.x - child.r) - 64;
            const minY = Math.min(parent.y - parent.r, child.y - child.r) - 48;
            const maxX = Math.max(parent.x + parent.r, child.x + child.r) + 64;
            const maxY = Math.max(parent.y + parent.r, child.y + child.r) + 80;
            const cw = canvas.clientWidth;
            const ch = canvas.clientHeight;
            const w = Math.max(80, maxX - minX);
            const h = Math.max(80, maxY - minY);
            const availW = Math.max(160, cw - margin * 2);
            const availH = Math.max(160, ch - margin * 2);
            const needed = Math.min(availW / w, availH / h);
            let scale = viewRef.current.scale || 1;
            if (Number.isFinite(needed) && needed < scale) {
              scale = clamp(needed, MIN_SCALE, scale);
            } else if (scale < 1.05 && Number.isFinite(needed)) {
              scale = clamp(Math.min(needed, 1.05), MIN_SCALE, 1.05);
            }
            const cx = (minX + maxX) / 2;
            const cy = (minY + maxY) / 2;
            setView({
              x: cw / 2 - cx * scale,
              y: ch / 2 - cy * scale,
              scale,
            });
          }
          framedFor.current = key;
          return;
        }
      }
      if (framedFor.current === key) return;
      framedFor.current = key;
      if (floatedRef.current) return;
      fitRef.current();
    });
    return () => cancelAnimationFrame(raf);
  }, [center, viewEpoch, placed, parentOf]);

  /* ---------------- pan + zoom ---------------- */
  useEffect(() => {
    function clientToWorldEvt(clientX: number, clientY: number) {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      const v = viewRef.current;
      return {
        x: (clientX - rect.left - v.x) / (v.scale || 1),
        y: (clientY - rect.top - v.y) / (v.scale || 1),
      };
    }
    function hitsInBox(sx: number, sy: number, ex: number, ey: number): string[] {
      const a = clientToWorldEvt(sx, sy);
      const b = clientToWorldEvt(ex, ey);
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      const minY = Math.min(a.y, b.y);
      const maxY = Math.max(a.y, b.y);
      const ids: string[] = [];
      placedRef.current.forEach((p) => {
        if (p.id === SYNTH) return;
        const cx = Math.max(minX, Math.min(maxX, p.x));
        const cy = Math.max(minY, Math.min(maxY, p.y));
        if (Math.hypot(p.x - cx, p.y - cy) <= p.r) ids.push(p.id);
      });
      return ids;
    }
    function paintMarquee(box: { sx: number; sy: number; x: number; y: number }) {
      const canvas = canvasRef.current;
      const rect = canvas?.getBoundingClientRect();
      const ox = rect?.left ?? 0;
      const oy = rect?.top ?? 0;
      setMarquee({
        x0: box.sx - ox,
        y0: box.sy - oy,
        x1: box.x - ox,
        y1: box.y - oy,
      });
    }
    function onMove(e: PointerEvent) {
      const box = marqueeRef.current;
      if (box) {
        box.x = e.clientX;
        box.y = e.clientY;
        if (Math.hypot(e.clientX - box.sx, e.clientY - box.sy) > 4) box.moved = true;
        paintMarquee(box);
        if (box.moved) {
          setSelected(new Set([...box.base, ...hitsInBox(box.sx, box.sy, box.x, box.y)]));
        }
        return;
      }
      const moving = floatDragRef.current;
      if (moving) {
        const sc = viewRef.current.scale || 1;
        const dx = (e.clientX - moving.sx) / sc;
        const dy = (e.clientY - moving.sy) / sc;
        if (Math.hypot(e.clientX - moving.sx, e.clientY - moving.sy) > 4) {
          moving.moved = true;
        }
        for (const m of moving.members) {
          m.x = m.ox + dx;
          m.y = m.oy + dy;
        }
        setFloatDrag({
          members: moving.members.map((m) => ({ id: m.id, x: m.x, y: m.y })),
        });
        return;
      }
      const linking = linkGesture.current;
      if (linking) {
        if (!linking.active) {
          if (Math.hypot(e.clientX - linking.sx, e.clientY - linking.sy) < 8) return;
          linking.active = true;
          suppressClick.current = true;
          if (clickTimer.current != null) {
            window.clearTimeout(clickTimer.current);
            clickTimer.current = null;
          }
        }
        const w = clientToWorldEvt(e.clientX, e.clientY);
        setLink({ from: linking.id, x: w.x, y: w.y });
        setDropId(hitAt(w.x, w.y, linking.id));
        return;
      }
      const d = pan.current;
      if (!d) return;
      const dx = e.clientX - d.sx;
      const dy = e.clientY - d.sy;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) d.moved = true;
      setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }));
    }
    function onUp(e: PointerEvent) {
      const box = marqueeRef.current;
      if (box) {
        marqueeRef.current = null;
        setMarquee(null);
        if (box.moved) {
          suppressClick.current = true;
          setSelected(new Set([...box.base, ...hitsInBox(box.sx, box.sy, box.x, box.y)]));
          window.setTimeout(() => {
            suppressClick.current = false;
          }, 80);
        }
        return;
      }
      const moving = floatDragRef.current;
      if (moving) {
        floatDragRef.current = null;
        setFloatDrag(null);
        if (moving.moved) {
          suppressClick.current = true;
          onMoveNodesRef.current(
            moving.members.map((m) => ({ id: m.id, x: m.x, y: m.y }))
          );
          window.setTimeout(() => {
            suppressClick.current = false;
          }, 80);
        }
        return;
      }
      const linking = linkGesture.current;
      if (linking) {
        linkGesture.current = null;
        if (linking.active) {
          const w = clientToWorldEvt(e.clientX, e.clientY);
          const over = hitAt(w.x, w.y, linking.id);
          if (over) {
            focusRef.current = { parent: linking.id, child: over };
            onConnectRef.current(linking.id, over);
            setExpanded((prev) => {
              if (prev.has(linking.id)) return prev;
              const next = new Set(prev);
              next.add(linking.id);
              return next;
            });
          }
          setLink(null);
          setDropId(null);
          window.setTimeout(() => {
            suppressClick.current = false;
          }, 80);
        }
        return;
      }
      const d = pan.current;
      const panMoved = d?.moved ?? false;
      pan.current = null;
      setPanning(false);
      if (d && !panMoved) setSelected(new Set());
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    function onWheel(e: WheelEvent) {
      e.preventDefault();
      const rect = el!.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      setView((v) => {
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        const ns = clamp(v.scale * factor, MIN_SCALE, MAX_SCALE);
        const wx = (mx - v.x) / v.scale;
        const wy = (my - v.y) / v.scale;
        return { x: mx - wx * ns, y: my - wy * ns, scale: ns };
      });
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  function zoomBy(factor: number) {
    const el = canvasRef.current;
    if (!el) return;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    setView((v) => {
      const ns = clamp(v.scale * factor, MIN_SCALE, MAX_SCALE);
      const wx = (cx - v.x) / v.scale;
      const wy = (cy - v.y) / v.scale;
      return { x: cx - wx * ns, y: cy - wy * ns, scale: ns };
    });
  }

  function beginMarquee(e: { clientX: number; clientY: number; shiftKey: boolean }) {
    marqueeRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      x: e.clientX,
      y: e.clientY,
      moved: false,
      base: e.shiftKey ? [...selectedRef.current] : [],
    };
    const rect = canvasRef.current?.getBoundingClientRect();
    const ox = rect?.left ?? 0;
    const oy = rect?.top ?? 0;
    setMarquee({
      x0: e.clientX - ox,
      y0: e.clientY - oy,
      x1: e.clientX - ox,
      y1: e.clientY - oy,
    });
  }

  function onBackgroundPointerDown(e: React.PointerEvent) {
    if (e.button === 1) {
      e.preventDefault();
      setCtxMenu(null);
      setEdgeMenu(null);
      beginMarquee(e);
      return;
    }
    if (e.button !== 0) return;
    setCtxMenu(null);
    pan.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: view.x,
      oy: view.y,
      moved: false,
    };
    setPanning(true);
  }

  /* ---------------- node interactions ---------------- */
  function onNodeClick(id: string) {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    setSelected(new Set([id]));
  }

  function onNodeDoubleClick(id: string) {
    if (clickTimer.current != null) {
      window.clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
    const p = placedRef.current.get(id);
    const canvas = canvasRef.current;
    if (!p || !canvas) return;
    const scale = viewRef.current.scale || 1;
    setView({
      x: canvas.clientWidth / 2 - p.x * scale,
      y: canvas.clientHeight / 2 - p.y * scale,
      scale,
    });
  }

  function onNodeContextMenu(e: React.MouseEvent, id: string) {
    e.preventDefault();
    e.stopPropagation();
    if (id === SYNTH) return;
    pan.current = null;
    setPanning(false);
    setEdgeMenu(null);
    if (!selectedRef.current.has(id)) setSelected(new Set([id]));
    setCtxMenu({ id, x: e.clientX, y: e.clientY });
  }

  useEffect(() => {
    if (!ctxMenu && !edgeMenu) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setCtxMenu(null);
        setEdgeMenu(null);
      }
    }
    function close(e: Event) {
      const t = e.target;
      if (t instanceof Element && t.closest(".node-menu")) return;
      setCtxMenu(null);
      setEdgeMenu(null);
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", close);
    window.addEventListener("wheel", close, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("wheel", close);
    };
  }, [ctxMenu, edgeMenu]);

  function attach(from: string, to: string) {
    focusRef.current = { parent: from, child: to };
    onConnect(from, to);
    setExpanded((prev) => {
      const next = new Set(prev);
      next.add(from);
      return next;
    });
  }

  function addStep(parentId: string) {
    const p = viewPlaced.get(parentId);
    const wx = p ? p.x : 0;
    const wy = p ? p.y + 120 : 120;
    onCreateLinked(parentId, wx, wy, "down");
    setExpanded((prev) => new Set(prev).add(parentId));
    setCtxMenu(null);
  }

  /* ---------------- icon + helpers ---------------- */
  function iconFor(id: string, isCentre: boolean): string {
    if (isCentre && id === SYNTH) {
      return synthSpec ? resolveIcon(synthSpec.icon) : "/assets/dragon-crest.png";
    }
    const node = nodeById.get(id);
    if (!node) return "/assets/dragon-crest.png";
    if (node.icon) return resolveIcon(node.icon);
    const spec = node.specId ? specById.get(node.specId) : undefined;
    if (isLabel(node) && spec) return resolveIcon(spec.icon);
    if (spec && isCentre) return resolveIcon(spec.icon);
    return resolveIcon(ICON_PRESETS[hashIndex(node.id, ICON_PRESETS.length)]!.key);
  }

  function labelFor(id: string, isCentre: boolean): string {
    if (isCentre && id === SYNTH) return title;
    const node = nodeById.get(id);
    return node?.title?.trim() || "Untitled";
  }

  function statusOf(id: string): NodeStatus {
    const node = nodeById.get(id);
    if (!node || isLabel(node)) return "neutral";
    return node.status;
  }

  /* ---------------- render geometry ---------------- */
  const pad = 140;
  let extMinX = bounds.minX;
  let extMinY = bounds.minY;
  let extMaxX = bounds.maxX;
  let extMaxY = bounds.maxY;
  if (link) {
    extMinX = Math.min(extMinX, link.x);
    extMinY = Math.min(extMinY, link.y);
    extMaxX = Math.max(extMaxX, link.x);
    extMaxY = Math.max(extMaxY, link.y);
  }
  const svgOx = extMinX - pad;
  const svgOy = extMinY - pad;
  const svgW = Math.max(2, extMaxX - extMinX + pad * 2);
  const svgH = Math.max(2, extMaxY - extMinY + pad * 2);

  type Line = {
    id: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    goal: boolean;
    real: boolean;
  };
  const lines: Line[] = [];
  viewPlaced.forEach((c) => {
    if (c.id === layoutCenter) return;
    const parentId = parentOf.get(c.id);
    if (!parentId) return;
    const p = viewPlaced.get(parentId);
    if (!p) return;
    const dx = c.x - p.x;
    const dy = c.y - p.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const realSpoke =
      (parentId === center && synthetic && centerChildren.includes(c.id)) ||
      (childrenOf.get(parentId) ?? []).includes(c.id);
    lines.push({
      id: c.id,
      x1: p.x + ux * (p.r + 2) - svgOx,
      y1: p.y + uy * (p.r + 2) - svgOy,
      x2: c.x - ux * (c.r + 2) - svgOx,
      y2: c.y - uy * (c.r + 2) - svgOy,
      goal: statusOf(c.id) === "goal",
      real: realSpoke,
    });
  });

  type Bond = { id: string; d: string };
  const bonds: Bond[] = [];
  for (const edge of edges) {
    if (!isSideEdge(edge)) continue;
    const a = viewPlaced.get(edge.from);
    const b = viewPlaced.get(edge.to);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const bow = Math.min(56, dist * 0.2);
    const x1 = a.x + ux * (a.r + 4) - svgOx;
    const y1 = a.y + uy * (a.r + 4) - svgOy;
    const x2 = b.x - ux * (b.r + 4) - svgOx;
    const y2 = b.y - uy * (b.r + 4) - svgOy;
    const cpx = (x1 + x2) / 2 + -uy * bow;
    const cpy = (y1 + y2) / 2 + ux * bow;
    bonds.push({
      id: edge.id,
      d: `M ${x1} ${y1} Q ${cpx} ${cpy} ${x2} ${y2}`,
    });
  }

  let preview: { x1: number; y1: number; x2: number; y2: number } | null = null;
  if (link) {
    const from = viewPlaced.get(link.from);
    if (from) {
      const dx = link.x - from.x;
      const dy = link.y - from.y;
      const dist = Math.hypot(dx, dy) || 1;
      preview = {
        x1: from.x + (dx / dist) * (from.r + 4) - svgOx,
        y1: from.y + (dy / dist) * (from.r + 4) - svgOy,
        x2: link.x - svgOx,
        y2: link.y - svgOy,
      };
    }
  }

  const placedList = Array.from(viewPlaced.values()).sort((a, b) => a.depth - b.depth);
  const ctxNode = ctxMenu ? nodeById.get(ctxMenu.id) : undefined;
  const ctxIsLabel = ctxNode ? isLabel(ctxNode) : false;
  const menuIds =
    ctxMenu && selected.has(ctxMenu.id)
      ? [...selected]
      : ctxMenu
        ? [ctxMenu.id]
        : [];
  const habitOn =
    menuIds.length > 0 && menuIds.every((id) => nodeById.get(id)?.habit);

  return (
    <div
      ref={canvasRef}
      className={`star-canvas ${panning ? "is-panning" : ""} ${
        link ? "is-linking" : ""
      }`}
      onPointerDown={onBackgroundPointerDown}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onDragOver={(e) => {
        if (!dragFrom.current) return;
        e.preventDefault();
        const w = clientToWorld(e.clientX, e.clientY);
        setLink({ from: dragFrom.current, x: w.x, y: w.y });
        setDropId(hitAt(w.x, w.y, dragFrom.current));
      }}
      onDrop={(e) => {
        if (!dragFrom.current) return;
        e.preventDefault();
        const from = dragFrom.current;
        const w = clientToWorld(e.clientX, e.clientY);
        const over = hitAt(w.x, w.y, from);
        if (over) attach(from, over);
        clearDrag();
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="star-sky" />
      <div
        className="star-world"
        style={{
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
        }}
      >
        <svg
          className="star-edges"
          style={{ left: svgOx, top: svgOy }}
          width={svgW}
          height={svgH}
        >
          {lines.map((l) => (
            <g key={`edge-${l.id}`}>
              <line
                className="star-edge glow"
                x1={l.x1}
                y1={l.y1}
                x2={l.x2}
                y2={l.y2}
              />
              <line
                className={`star-edge ${l.goal ? "goal" : ""}`}
                x1={l.x1}
                y1={l.y1}
                x2={l.x2}
                y2={l.y2}
              />
              <line
                className="star-edge hit"
                x1={l.x1}
                y1={l.y1}
                x2={l.x2}
                y2={l.y2}
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu(null);
                  setEdgeMenu({
                    childId: l.id,
                    x: e.clientX,
                    y: e.clientY,
                  });
                }}
              >
                <title>Right-click to cut this line</title>
              </line>
            </g>
          ))}
          {bonds.map((b) => (
            <g key={`bond-${b.id}`}>
              <path className="star-bond glow" d={b.d} />
              <path className="star-bond line" d={b.d} />
              <path
                className="star-bond hit"
                d={b.d}
                onPointerDown={(e) => e.stopPropagation()}
                onPointerUp={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  onDeleteEdge(b.id);
                }}
              >
                <title>Click to remove this connection</title>
              </path>
            </g>
          ))}
          {preview && (
            <line
              className="star-edge preview"
              x1={preview.x1}
              y1={preview.y1}
              x2={preview.x2}
              y2={preview.y2}
            />
          )}
        </svg>

        {placedList.map((p) => {
          const isCentre = p.id === layoutCenter;
          const node = nodeById.get(p.id);
          const status = isCentre ? "neutral" : statusOf(p.id);
          const kids = childrenOf.get(p.id) ?? [];
          const open = isExpanded(p.id) && kids.length > 0;
          const canOpen = kids.length > 0;
          const cls = [
            "star-node",
            isCentre ? "is-center" : "",
            p.id === SYNTH && !synthSpec ? "is-synthetic" : "",
            node && isLabel(node) ? "is-label" : "",
            node?.detached ? "is-floating" : "",
            !isCentre ? status : "",
            canOpen ? "can-open" : "",
            open ? "is-open" : "",
            hover?.id === p.id ? "is-hover" : "",
            link?.from === p.id ? "is-source" : "",
            dropId === p.id ? "is-drop" : "",
            selected.has(p.id) ? "is-selected" : "",
          ]
            .filter(Boolean)
            .join(" ");
          const border = node?.border;
          return (
            <div
              key={p.id}
              className={cls}
              role="button"
              tabIndex={0}
              aria-label={labelFor(p.id, isCentre)}
              draggable={false}
              style={{
                left: p.x - p.r,
                top: p.y - p.r,
                width: p.r * 2,
                height: p.r * 2,
                ...(border
                  ? ({
                      "--edge": border,
                      "--glow": glowOf(border),
                    } as React.CSSProperties)
                  : null),
              }}
              onPointerDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu(null);
                  setEdgeMenu(null);
                  if (p.id !== SYNTH) beginMarquee(e);
                  return;
                }
                if (e.button !== 0) return;
                e.stopPropagation();
                setCtxMenu(null);
                setEdgeMenu(null);
                if (p.id === SYNTH) return;
                if (e.shiftKey) {
                  linkGesture.current = {
                    id: p.id,
                    sx: e.clientX,
                    sy: e.clientY,
                    active: false,
                  };
                  floatDragRef.current = null;
                  return;
                }
                e.preventDefault();
                const already = selectedRef.current.has(p.id);
                const ids = already ? [...selectedRef.current] : [p.id];
                if (!already) setSelected(new Set([p.id]));
                floatDragRef.current = {
                  sx: e.clientX,
                  sy: e.clientY,
                  moved: false,
                  members: ids.flatMap((id) => {
                    const spot = placedRef.current.get(id);
                    if (!spot) return [];
                    return [{ id, ox: spot.x, oy: spot.y, x: spot.x, y: spot.y }];
                  }),
                };
                linkGesture.current = null;
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                onNodeClick(p.id);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onNodeDoubleClick(p.id);
              }}
              onContextMenu={(e) => onNodeContextMenu(e, p.id)}
              onMouseEnter={(e) => {
                const rect = canvasRef.current?.getBoundingClientRect();
                const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
                if (!rect) return;
                setHover({
                  id: p.id,
                  x: b.left - rect.left + b.width / 2,
                  y: b.top - rect.top,
                });
              }}
              onMouseLeave={() =>
                setHover((h) => (h?.id === p.id ? null : h))
              }
            >
              {selected.has(p.id) && <span className="star-select" />}
              {node?.habit && (
                <span
                  className="star-habit"
                  title="Habit — a step toward the next goal"
                  style={{ fontSize: Math.max(10, p.r * 0.46) }}
                >
                  H
                </span>
              )}
              <span className="star-halo" />
              <span className="star-disc">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={iconFor(p.id, isCentre)} alt="" draggable={false} />
              </span>
              {showLabels && (
                <span className="star-label-under">
                  {labelFor(p.id, isCentre)}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {marquee && (
        <div
          className="star-marquee"
          style={{
            left: Math.min(marquee.x0, marquee.x1),
            top: Math.min(marquee.y0, marquee.y1),
            width: Math.abs(marquee.x1 - marquee.x0),
            height: Math.abs(marquee.y1 - marquee.y0),
          }}
        />
      )}

      {hover && !showLabels && (
        <div
          className="star-tip"
          style={{ left: hover.x, top: hover.y }}
        >
          <span className="star-tip-name">
            {labelFor(hover.id, hover.id === center)}
          </span>
          {(() => {
            const node = nodeById.get(hover.id);
            if (!node) return null;
            return (
              <>
                {node.habit ? (
                  <span className="star-tip-note">Habit</span>
                ) : null}
                {node.note ? (
                  <span className="star-tip-note">{node.note}</span>
                ) : null}
                {!isLabel(node) ? (
                  <span className={`star-tip-status ${node.status}`}>
                    {STATUS_HINT[node.status]}
                  </span>
                ) : null}
              </>
            );
          })()}
        </div>
      )}

      {/* view controls */}
      <div
        className="absolute bottom-3 right-3 z-30 flex flex-col gap-1.5"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          className="btn-steel !px-3 !py-1.5"
          onClick={() => zoomBy(1.2)}
          title="Zoom in"
        >
          +
        </button>
        <button
          className="btn-steel !px-3 !py-1.5"
          onClick={() => zoomBy(1 / 1.2)}
          title="Zoom out"
        >
          −
        </button>
        <button
          className="btn-steel !px-3 !py-1.5"
          onClick={fit}
          title="Show everything"
        >
          ⤢
        </button>
        <button
          className="btn-steel !px-3 !py-1.5"
          onClick={snapLayout}
          title="Arrange these icons into a star. Undo puts your spots back."
        >
          Snap
        </button>
        {canUndo && (
          <button
            className="btn-steel !px-3 !py-1.5"
            onClick={onUndo}
            title="Put every icon back where it was before the last snap"
          >
            Undo
          </button>
        )}
      </div>

      <div className="absolute bottom-3 left-3 z-30 text-[11px] text-[#8b909b] pointer-events-none">
        {Math.round(view.scale * 100)}%
      </div>
      {goalFocus.size > 0 && (
        <div className="star-focus-note">Goals only</div>
      )}

      {edgeMenu && (
        <div
          className="node-menu steel-panel gold-trim"
          style={{ left: edgeMenu.x, top: edgeMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="node-menu-item danger"
            onClick={() => {
              const id = edgeMenu.childId;
              setEdgeMenu(null);
              onCut(id, viewPlaced.get(id)?.x ?? 0, viewPlaced.get(id)?.y ?? 0);
            }}
          >
            Cut line
          </button>
        </div>
      )}

      {ctxMenu && ctxNode && (
        <div
          className="node-menu steel-panel gold-trim"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {menuIds.length > 1 && (
            <div className="node-menu-head">{menuIds.length} icons</div>
          )}
          {!ctxIsLabel && (
            <>
              <div className="node-menu-head">Status</div>
              <div className="star-status-row">
                {STATUS_RING.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`star-status-dot ${s} ${
                      menuIds.length === 1 && ctxNode.status === s ? "on" : ""
                    }`}
                    title={s === "goal" ? "My goal (golden)" : STATUS_META[s].label}
                    onClick={() => {
                      onUpdateNodes(menuIds, () => ({ status: s }));
                      setCtxMenu(null);
                    }}
                  />
                ))}
              </div>
              <div className="node-menu-sep" />
            </>
          )}
          <div className="node-menu-head">Size</div>
          <div className="star-size-row">
            <button
              type="button"
              className="node-menu-item"
              onClick={() =>
                onUpdateNodes(menuIds, (n) => ({
                  scale:
                    Math.round(
                      Math.max(MIN_ICON, Math.min(MAX_ICON, (n.scale ?? 1) / 1.18)) * 100
                    ) / 100,
                }))
              }
            >
              Smaller
            </button>
            <button
              type="button"
              className="node-menu-item"
              onClick={() =>
                onUpdateNodes(menuIds, (n) => ({
                  scale:
                    Math.round(
                      Math.max(MIN_ICON, Math.min(MAX_ICON, (n.scale ?? 1) * 1.18)) * 100
                    ) / 100,
                }))
              }
            >
              Bigger
            </button>
          </div>
          <div className="node-menu-head">Border color</div>
          <div className="star-swatch-row">
            {BORDER_SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                className={`star-swatch ${ctxNode.border === c ? "on" : ""}`}
                style={{ background: c }}
                title="Border color"
                onClick={() => onUpdateNodes(menuIds, () => ({ border: c }))}
              />
            ))}
            <label className="star-swatch pick" title="Pick a color">
              <input
                type="color"
                aria-label="Pick a border color"
                value={
                  ctxNode.border && /^#[0-9a-fA-F]{6}$/.test(ctxNode.border)
                    ? ctxNode.border
                    : "#8f9bb0"
                }
                onChange={(e) =>
                  onUpdateNodes(menuIds, () => ({ border: e.target.value }))
                }
              />
            </label>
          </div>
          <button
            type="button"
            className="node-menu-item"
            onClick={() => {
              onUpdateNodes(menuIds, () => ({ border: undefined }));
              setCtxMenu(null);
            }}
          >
            Use status color
          </button>
          <button
            type="button"
            className="node-menu-item"
            onClick={() => {
              onUpdateNodes(menuIds, () => ({ habit: habitOn ? undefined : true }));
              setCtxMenu(null);
            }}
          >
            {habitOn ? "Remove habit H" : "Habit H"}
          </button>
          <div className="node-menu-sep" />
          {ctxMenu.id !== layoutCenter &&
            ctxMenu.id !== center &&
            !ctxNode.detached && (
            <button
              type="button"
              className="node-menu-item"
              onClick={() => {
                const id = ctxMenu.id;
                const spot = viewPlaced.get(id);
                setCtxMenu(null);
                onCut(id, spot?.x ?? 0, spot?.y ?? 0);
              }}
            >
              Disconnect
            </button>
          )}
          <button
            type="button"
            className="node-menu-item"
            onClick={() => addStep(ctxMenu.id)}
          >
            Add next step
          </button>
          <button
            type="button"
            className="node-menu-item"
            onClick={() => {
              const id = ctxMenu.id;
              setCtxMenu(null);
              onEditNode(id);
            }}
          >
            Edit…
          </button>
          <div className="node-menu-sep" />
          <button
            type="button"
            className="node-menu-item danger"
            onClick={() => {
              const id = ctxMenu.id;
              setCtxMenu(null);
              onDeleteNode(id);
            }}
          >
            Delete{ctxNode.title.trim() ? ` “${ctxNode.title.trim()}”` : ""}
          </button>
        </div>
      )}
    </div>
  );
}

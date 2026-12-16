"use client";

import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { BoardMode, MindMap, MapNode, NodeRole, Spec, EdgeKind } from "@/lib/types";
import { ALL_SPECS, GOALS_VIEW, HABIT_GOALS_VIEW, HABIT_HUB_ID, boardModeOf, isGoalsBoard, isHabitSpec, isLabel, isSideEdge, isVirtualSpec, roleOf, specInMode } from "@/lib/types";
import {
  ACCENT_PRESETS,
  createDefaultMap,
  ICON_PRESETS,
  newId,
  pickUnusedIcon,
  collectUploadedIcons,
  resolveIcon,
  withUniqueIcons,
} from "@/lib/presets";
import { loadState, saveState, exportState, importState } from "@/lib/storage";
import { applyIconZip, buildIconZip } from "@/lib/iconPack";
import { organizeMap } from "@/lib/layout";
import {
  moveSubtreeToSpec,
  specProgress,
  subtreeIds,
  buildGoalsView,
  unfinishedGoalCount,
  goalsViewSourceId,
  ensureHabitHub,
  ensureHabitLaneSpecs,
  habitTabSpecs,
  isHabitOverviewSpec,
  spawnHabitLaneSpec,
  GOALS_SPEC,
  HABIT_GOALS_SPEC,
} from "@/lib/specs";
import StarCanvas from "@/components/StarCanvas";
import NodeEditorModal from "@/components/NodeEditorModal";
import SpecEditorModal from "@/components/SpecEditorModal";

type EditTarget = { node: MapNode; isNew: boolean } | null;

export default function Page() {
  const [map, setMap] = useState<MindMap>(() => createDefaultMap());
  const [loaded, setLoaded] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [target, setTarget] = useState<EditTarget>(null);
  const [specTarget, setSpecTarget] = useState<Spec | null>(null);
  const [viewEpoch, setViewEpoch] = useState(0);
  const layoutUndo = useRef<Record<
    string,
    { x: number; y: number; detached?: boolean }
  > | null>(null);
  const [canUndoLayout, setCanUndoLayout] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const iconPackRef = useRef<HTMLInputElement>(null);
  const specScrollRef = useRef<HTMLDivElement>(null);
  const dragSpecIdRef = useRef<string | null>(null);
  const skipSpecClickRef = useRef(false);
  const [draggingSpecId, setDraggingSpecId] = useState<string | null>(null);
  const [dragOverSpecKey, setDragOverSpecKey] = useState<string | null>(null);
  const [boardW, setBoardW] = useState(1760);

  // Load persisted map only on the client to avoid hydration mismatch.
  useEffect(() => {
    setMap(loadState());
    setLoaded(true);
    setViewEpoch((n) => n + 1);
  }, []);

  useEffect(() => {
    if (loaded) saveState(map);
  }, [map, loaded]);

  useEffect(() => {
    if (!loaded) return;
    if (map.nodes.every((n) => isLabel(n) || n.icon)) return;
    setMap((m) => ({ ...m, nodes: withUniqueIcons(m.nodes) }));
  }, [loaded, map.nodes]);

  useEffect(() => {
    const flush = () => saveState(map);
    window.addEventListener("beforeunload", flush);
    return () => window.removeEventListener("beforeunload", flush);
  }, [map]);

  useEffect(() => {
    if (!loaded) return;
    const scroller = specScrollRef.current;
    if (!scroller) return;
    function onWheel(e: WheelEvent) {
      const el = specScrollRef.current;
      if (!el) return;
      if (el.scrollWidth <= el.clientWidth) return;
      if (e.deltaY === 0 && e.deltaX === 0) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY + e.deltaX;
    }
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", onWheel);
  }, [loaded]);

  useEffect(() => {
    function measure() {
      setBoardW(Math.max(640, window.innerWidth - 32));
    }
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useEffect(() => {
    if (!isGoalsBoard(map.activeSpecId)) return;
    setViewEpoch((n) => n + 1);
  }, [boardW, map.activeSpecId]);

  const isGoalsView = map.activeSpecId === GOALS_VIEW;
  const isHabitGoalsView = map.activeSpecId === HABIT_GOALS_VIEW;
  const isAnyGoalsView = isGoalsView || isHabitGoalsView;
  const goalCount = unfinishedGoalCount(map, "achievement");
  const habitGoalCount = unfinishedGoalCount(map, "habit");
  const goalsView = useMemo(() => {
    if (map.activeSpecId === GOALS_VIEW) {
      return buildGoalsView(map, boardW, "achievement");
    }
    if (map.activeSpecId === HABIT_GOALS_VIEW) {
      return buildGoalsView(map, boardW, "habit");
    }
    return null;
  }, [map, boardW]);

  const boardMode = boardModeOf(map);
  const isHabitsMode = boardMode === "habits";
  const modeSpecs = useMemo(
    () => (map.specs ?? []).filter((s) => specInMode(s, boardMode)),
    [map.specs, boardMode]
  );
  const modeSpecIds = useMemo(
    () => new Set(modeSpecs.map((s) => s.id)),
    [modeSpecs]
  );

  const visibleNodes = useMemo(() => {
    if (map.activeSpecId === ALL_SPECS) {
      return map.nodes.filter((n) => n.specId && modeSpecIds.has(n.specId));
    }
    if (goalsView) return goalsView.nodes;
    return map.nodes.filter((n) => n.specId === map.activeSpecId);
  }, [map, map.activeSpecId, goalsView, modeSpecIds]);

  const visibleEdges = useMemo(() => {
    if (goalsView) {
      const ids = new Set(goalsView.nodes.map((n) => n.id));
      const links = map.edges.filter(
        (e) => isSideEdge(e) && ids.has(e.from) && ids.has(e.to)
      );
      return [...goalsView.edges, ...links];
    }
    const ids = new Set(visibleNodes.map((n) => n.id));
    return map.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  }, [map.edges, visibleNodes, goalsView]);

  const specs = map.specs ?? [];
  const uploadedIcons = useMemo(
    () =>
      collectUploadedIcons([
        ...specs.map((s) => s.icon),
        ...map.nodes.map((n) => n.icon),
      ]),
    [specs, map.nodes]
  );

  /* ---------------- node ops ---------------- */
  function openEditNode(id: string) {
    const node = map.nodes.find((n) => n.id === goalsViewSourceId(id));
    if (node) setTarget({ node, isNew: false });
  }

  function saveNode(node: MapNode) {
    setMap((m) => {
      const prev = m.nodes.find((n) => n.id === node.id);
      let next = m;
      if (
        prev &&
        node.specId &&
        prev.specId !== node.specId &&
        !isVirtualSpec(node.specId)
      ) {
        next = moveSubtreeToSpec(next, node.id, node.specId);
      }
      const specId = isGoalsBoard(node.specId) ? prev?.specId : node.specId;
      const exists = next.nodes.some((n) => n.id === node.id);
      const saved: MapNode = {
        ...node,
        specId: specId ?? prev?.specId ?? next.specs[0]?.id,
        icon:
          isLabel(node) || node.icon
            ? node.icon
            : pickUnusedIcon(
                next.nodes.filter((n) => n.id !== node.id).map((n) => n.icon)
              ),
      };
      // A habit subgroup carries its specialization's name — keep the tab
      // label in step when the node is renamed through the editor.
      const specForSaved = next.specs.find((s) => s.id === saved.specId);
      const syncSpecName =
        specForSaved &&
        isHabitSpec(specForSaved) &&
        !isHabitOverviewSpec(next, specForSaved) &&
        roleOf(saved) === "subgroup" &&
        saved.title.trim().length > 0;
      return {
        ...next,
        nodes: exists
          ? next.nodes.map((n) => (n.id === node.id ? { ...n, ...saved } : n))
          : [...next.nodes, saved],
        specs: syncSpecName
          ? next.specs.map((s) =>
              s.id === specForSaved!.id ? { ...s, name: saved.title.trim() } : s
            )
          : next.specs,
      };
    });
    setTarget(null);
  }

  function deleteNode(id: string) {
    const src = goalsViewSourceId(id);
    setMap((m) => ({
      ...m,
      nodes: m.nodes.filter((n) => n.id !== src),
      edges: m.edges.filter((e) => e.from !== src && e.to !== src),
    }));
    setTarget(null);
  }

  /** Size, border, habit mark, and status. Applies to every selected icon. */
  function updateNodes(
    ids: string[],
    recipe: (n: MapNode) => Partial<MapNode>
  ) {
    const set = new Set<string>();
    for (const id of ids) {
      const src = goalsViewSourceId(id);
      if (src) set.add(src);
    }
    if (set.size === 0) return;
    setMap((m) => ({
      ...m,
      nodes: m.nodes.map((n) =>
        set.has(n.id) ? { ...n, ...recipe(n) } : n
      ),
    }));
  }

  function addNode(role: NodeRole = "item") {
    const titles: Record<NodeRole, string> = {
      item: "New Box",
      group: "New Group",
      subgroup: "New Subgroup",
      set: "New Set",
    };
    if (isHabitsMode && map.activeSpecId === ALL_SPECS && role === "subgroup") {
      const spawned = spawnHabitLaneSpec(map, "New Subgroup");
      setMap(spawned.map);
      setViewEpoch((n) => n + 1);
      setTarget({ node: spawned.node, isNew: false });
      return;
    }
    const specId = isVirtualSpec(map.activeSpecId)
      ? modeSpecs[0]?.id ?? map.specs[0]?.id
      : map.activeSpecId;
    const node: MapNode = {
      id: newId("n"),
      title: titles[role],
      status: "neutral",
      role,
      specId,
      icon: role === "item" ? pickUnusedIcon(map.nodes.map((n) => n.icon)) : undefined,
      x: 80 + Math.round(Math.random() * 80),
      y: 80 + Math.round(Math.random() * 80),
    };
    setMap((m) => ({
      ...m,
      nodes: [...m.nodes, node],
      activeSpecId: isGoalsBoard(m.activeSpecId) ? ALL_SPECS : m.activeSpecId,
    }));
    setViewEpoch((n) => n + 1);
    setTarget({ node, isNew: false });
  }

  function rememberLayout() {
    const snap: Record<string, { x: number; y: number; detached?: boolean }> = {};
    for (const n of map.nodes) {
      snap[n.id] = { x: n.x, y: n.y, detached: n.detached };
    }
    layoutUndo.current = snap;
    setCanUndoLayout(true);
  }

  function undoLayout() {
    const snap = layoutUndo.current;
    if (!snap) return;
    setMap((m) => ({
      ...m,
      nodes: m.nodes.map((n) => {
        const prev = snap[n.id];
        return prev
          ? { ...n, x: prev.x, y: prev.y, detached: prev.detached }
          : n;
      }),
    }));
    layoutUndo.current = null;
    setCanUndoLayout(false);
    setViewEpoch((v) => v + 1);
  }

  function applyPositions(spots: { id: string; x: number; y: number }[]) {
    rememberLayout();
    const bySource = new Map<string, { x: number; y: number }>();
    for (const s of spots) {
      const id = goalsViewSourceId(s.id);
      if (!id) continue;
      bySource.set(id, { x: Math.round(s.x), y: Math.round(s.y) });
    }
    setMap((m) => ({
      ...m,
      nodes: m.nodes.map((n) => {
        const p = bySource.get(n.id);
        return p ? { ...n, x: p.x, y: p.y } : n;
      }),
    }));
    setViewEpoch((v) => v + 1);
  }

  function organize() {
    rememberLayout();
    setMap((m) => {
      const prepared =
        boardModeOf(m) === "habits"
          ? ensureHabitHub(ensureHabitLaneSpecs(m))
          : m;
      return organizeMap(prepared);
    });
    setViewEpoch((n) => n + 1);
  }

  function selectSpec(id: string) {
    setMap((m) => ({ ...m, activeSpecId: id }));
    setViewEpoch((n) => n + 1);
  }

  function toggleBoardMode() {
    setMap((m) => {
      const nextMode: BoardMode = boardModeOf(m) === "habits" ? "goals" : "habits";
      const current = m.specs.find((s) => s.id === m.activeSpecId);
      let active = m.activeSpecId;
      if (isGoalsBoard(m.activeSpecId)) {
        active = nextMode === "habits" ? HABIT_GOALS_VIEW : GOALS_VIEW;
      } else if (m.activeSpecId !== ALL_SPECS) {
        if (nextMode === "habits" ? !isHabitSpec(current) : isHabitSpec(current)) {
          active = ALL_SPECS;
        }
      }
      const switched = { ...m, boardMode: nextMode, activeSpecId: active };
      if (nextMode !== "habits") return switched;
      const split = ensureHabitHub(ensureHabitLaneSpecs(switched));
      return (split.layoutVersion ?? 1) === 0 ? organizeMap(split) : split;
    });
    setViewEpoch((n) => n + 1);
  }

  /** Reorder a real specialization among the tab strip (All / Goals stay pinned). */
  function moveSpecTo(
    dragId: string,
    target: string | "start" | "end",
    place: "before" | "after" = "before"
  ) {
    setMap((m) => {
      const from = m.specs.findIndex((s) => s.id === dragId);
      if (from < 0) return m;
      const specs = [...m.specs];
      const [item] = specs.splice(from, 1);
      let to: number;
      if (target === "start") to = 0;
      else if (target === "end") to = specs.length;
      else {
        to = specs.findIndex((s) => s.id === target);
        if (to < 0) return m;
        if (place === "after") to += 1;
      }
      specs.splice(to, 0, item);
      const unchanged = specs.every((s, i) => s.id === m.specs[i]?.id);
      return unchanged ? m : { ...m, specs };
    });
  }

  function onSpecDragStart(e: DragEvent, id: string) {
    dragSpecIdRef.current = id;
    setDraggingSpecId(id);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", id);
    // Avoid the browser treating the click that ends a drag as a select.
    skipSpecClickRef.current = false;
  }

  function onSpecDragEnd() {
    dragSpecIdRef.current = null;
    setDraggingSpecId(null);
    setDragOverSpecKey(null);
  }

  function onSpecDragOver(e: DragEvent, key: string) {
    if (!dragSpecIdRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverSpecKey !== key) setDragOverSpecKey(key);
  }

  function onSpecDrop(e: DragEvent, target: string | "start" | "end") {
    e.preventDefault();
    const dragId = dragSpecIdRef.current ?? e.dataTransfer.getData("text/plain");
    setDragOverSpecKey(null);
    setDraggingSpecId(null);
    dragSpecIdRef.current = null;
    if (!dragId) return;
    if (target !== "start" && target !== "end" && target === dragId) return;
    let place: "before" | "after" = "before";
    if (target !== "start" && target !== "end") {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      if (e.clientX > rect.left + rect.width / 2) place = "after";
    }
    moveSpecTo(dragId, target, place);
    skipSpecClickRef.current = true;
  }

  function onSpecTabClick(id: string) {
    if (skipSpecClickRef.current) {
      skipSpecClickRef.current = false;
      return;
    }
    selectSpec(id);
  }

  function addSpec() {
    const spec: Spec = {
      id: newId("spec"),
      name: isHabitsMode ? "New Habit" : "New Spec",
      icon: ICON_PRESETS[map.specs.length % ICON_PRESETS.length].key,
      accent: ACCENT_PRESETS[map.specs.length % ACCENT_PRESETS.length],
      background: isHabitsMode ? "forest" : "steel",
      kind: isHabitsMode ? "habit" : "achievement",
    };
    const group: MapNode = {
      id: newId("n"),
      title: spec.name,
      status: "neutral",
      role: isHabitsMode ? "subgroup" : "group",
      specId: spec.id,
      x: 40,
      y: 40,
    };
    setMap((m) => {
      const next = {
        ...m,
        specs: [...m.specs, spec],
        activeSpecId: spec.id,
        nodes: [...m.nodes, group],
      };
      if (!isHabitsMode) return next;
      const withHub = ensureHabitHub(next);
      if (!withHub.nodes.some((n) => n.id === HABIT_HUB_ID)) return withHub;
      return {
        ...withHub,
        edges: [
          ...withHub.edges,
          { id: newId("e"), from: HABIT_HUB_ID, to: group.id, kind: "down" },
        ],
      };
    });
    setViewEpoch((n) => n + 1);
    setSpecTarget(spec);
  }

  function saveSpec(spec: Spec) {
    setMap((m) => ({
      ...m,
      specs: m.specs.map((s) => (s.id === spec.id ? spec : s)),
    }));
    setSpecTarget(null);
  }

  function deleteSpec(id: string) {
    setMap((m) => {
      const doomed = m.specs.find((s) => s.id === id);
      if (m.specs.length <= 1 || (doomed && isHabitOverviewSpec(m, doomed))) {
        return m;
      }
      const specs = m.specs.filter((s) => s.id !== id);
      const sameKind = specs.find((s) => specInMode(s, isHabitSpec(doomed) ? "habits" : "goals"));
      const fallback = sameKind?.id ?? ALL_SPECS;
      return {
        ...m,
        specs,
        activeSpecId: m.activeSpecId === id ? ALL_SPECS : m.activeSpecId,
        nodes: m.nodes.map((n) =>
          n.specId === id
            ? { ...n, specId: fallback === ALL_SPECS ? specs[0]?.id : fallback }
            : n
        ),
      };
    });
    setSpecTarget(null);
    setViewEpoch((n) => n + 1);
  }

  /* ---------------- edge ops ---------------- */
  /**
   * Drag from the parent icon onto the icon that should hang from it.
   * The target leaves its old branch and snaps under the new parent.
   */
  function connectNodes(fromId: string, toId: string) {
    const from = goalsViewSourceId(fromId);
    const to = goalsViewSourceId(toId);
    if (!from || !to || from === to) return;
    setMap((m) => {
      const source = m.nodes.find((n) => n.id === from);
      const target = m.nodes.find((n) => n.id === to);
      if (!source || !target) return m;
      const down = m.edges.filter((e) => !isSideEdge(e));
      if (subtreeIds(to, down).has(from)) return m;
      if (down.some((e) => e.from === from && e.to === to)) return m;
      let next = m;
      if (source.specId && !isGoalsBoard(source.specId)) {
        next = moveSubtreeToSpec(next, to, source.specId);
      }
      const edges = next.edges.filter((e) => isSideEdge(e) || e.to !== to);
      edges.push({ id: newId("e"), from, to, kind: "down" });
      return {
        ...next,
        edges,
        nodes: next.nodes.map((n) =>
          n.id === to ? { ...n, detached: false } : n
        ),
      };
    });
  }

  /** Cut the spoke into this icon and leave it floating at that spot. */
  function cutLine(childId: string, x: number, y: number) {
    const child = goalsViewSourceId(childId);
    if (!child) return;
    setMap((m) => ({
      ...m,
      nodes: m.nodes.map((n) =>
        n.id === child
          ? { ...n, detached: false, x: Math.round(x), y: Math.round(y) }
          : n
      ),
      edges: m.edges.filter((e) => isSideEdge(e) || e.to !== child),
    }));
  }

  function moveNodes(spots: { id: string; x: number; y: number }[]) {
    const bySource = new Map<string, { x: number; y: number }>();
    for (const s of spots) {
      const id = goalsViewSourceId(s.id);
      if (!id) continue;
      bySource.set(id, { x: Math.round(s.x), y: Math.round(s.y) });
    }
    if (bySource.size === 0) return;
    setMap((m) => ({
      ...m,
      nodes: m.nodes.map((n) => {
        const p = bySource.get(n.id);
        return p ? { ...n, x: p.x, y: p.y } : n;
      }),
    }));
  }

  function deleteEdge(id: string) {
    setMap((m) => ({ ...m, edges: m.edges.filter((e) => e.id !== id) }));
  }

  function createLinkedBox(
    fromId: string,
    x: number,
    y: number,
    kind: EdgeKind = "down"
  ) {
    const from = map.nodes.find((n) => n.id === fromId);
    const w = 196;
    const spawnLane =
      isHabitsMode &&
      map.activeSpecId === ALL_SPECS &&
      ((kind === "down" && fromId === HABIT_HUB_ID) ||
        (kind === "side" && from != null && roleOf(from) === "subgroup"));
    if (spawnLane) {
      const spawned = spawnHabitLaneSpec(map, "New Subgroup");
      const node = {
        ...spawned.node,
        x: Math.round(x - w / 2),
        y: Math.round(kind === "side" && from ? from.y : y),
      };
      setMap({
        ...spawned.map,
        nodes: spawned.map.nodes.map((n) => (n.id === node.id ? node : n)),
      });
      setViewEpoch((n) => n + 1);
      setTarget({ node, isNew: false });
      return;
    }
    const role: NodeRole =
      kind === "side" && from ? roleOf(from) : "item";
    const titles: Record<NodeRole, string> = {
      item: "New Box",
      group: "New Group",
      subgroup: "New Subgroup",
      set: "New Set",
    };
    const node: MapNode = {
      id: newId("n"),
      title: titles[role],
      status: "neutral",
      role,
      icon: role === "item" ? pickUnusedIcon(map.nodes.map((n) => n.icon)) : undefined,
      specId:
        from?.specId && !isGoalsBoard(from.specId)
          ? from.specId
          : isVirtualSpec(map.activeSpecId)
            ? modeSpecs[0]?.id ?? map.specs[0]?.id
            : map.activeSpecId,
      x: Math.round(
        isAnyGoalsView && from
          ? from.x + (kind === "side" ? 224 : 0)
          : x - w / 2
      ),
      y: Math.round(
        isAnyGoalsView && from
          ? from.y + (kind === "side" ? 0 : 100)
          : kind === "side" && from
            ? from.y
            : y
      ),
    };
    setMap((m) => {
      const edges = [
        ...m.edges,
        { id: newId("e"), from: fromId, to: node.id, kind },
      ];
      if (kind === "side") {
        const parent = m.edges.find(
          (e) => !isSideEdge(e) && e.to === fromId
        );
        if (parent) {
          edges.push({
            id: newId("e"),
            from: parent.from,
            to: node.id,
            kind: "down",
          });
        }
      }
      return {
        ...m,
        nodes: [...m.nodes, node],
        edges,
      };
    });
    setTarget({ node, isNew: false });
  }

  /* ---------------- import / export ---------------- */
  function doExport() {
    const blob = new Blob([exportState(map)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${map.title.replace(/\s+/g, "-").toLowerCase() || "talent-tree"}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function doExportIcons() {
    const packed = await buildIconZip(map);
    if (!packed) {
      alert("No uploaded icons to export yet. The built-in icons stay with the app.");
      return;
    }
    const blob = new Blob([Uint8Array.from(packed)], { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${map.title.replace(/\s+/g, "-").toLowerCase() || "talent-tree"}-icons.zip`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function onImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        setMap(importState(String(reader.result)));
      } catch {
        alert("That file is not a valid talent tree.");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  async function onImportIcons(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = applyIconZip(map, bytes);
      setMap(result.map);
      if (result.applied === 0) {
        alert("No icons in that zip matched a box on this tree.");
        return;
      }
      const skipped =
        result.skipped > 0
          ? ` ${result.skipped} did not match anything here.`
          : "";
      alert(
        `Restored ${result.applied} icon${result.applied === 1 ? "" : "s"}.${skipped}`
      );
    } catch {
      alert("That file is not an icon pack.");
    }
  }

  if (!loaded) {
    return (
      <main className="relative z-10 min-h-screen flex flex-col items-center justify-center gap-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/assets/dragon-crest.png"
          alt=""
          className="ornament w-[280px] max-w-[70vw] animate-pulse"
        />
        <div className="font-title gold-text text-2xl tracking-widest">
          Forging…
        </div>
      </main>
    );
  }

  const hint = editMode
    ? "Names shown. Drag an icon to move it. Middle-drag a box to select several, then drag one to move them together. Right-click for size, border, and a habit H. Shift-drag connects. Snap tries a star, and Undo puts your spots back."
    : "Drag an icon to move it. Middle-drag a box to select several, then drag one to move them together. Right-click for size, border, and a habit H. Shift-drag draws a line. Snap tries a star you can undo.";

  const modeGoalCount = isHabitsMode ? habitGoalCount : goalCount;
  const modeGoalsId = isHabitsMode ? HABIT_GOALS_VIEW : GOALS_VIEW;
  const modeGoalsSpec = isHabitsMode ? HABIT_GOALS_SPEC : GOALS_SPEC;
  const isModeGoalsView = isHabitsMode ? isHabitGoalsView : isGoalsView;
  const modeItemCount = map.nodes.filter(
    (n) => !isLabel(n) && n.specId && modeSpecIds.has(n.specId)
  ).length;

  const activeSpecObj = specs.find((s) => s.id === map.activeSpecId);
  const centerTitle = isGoalsView
    ? "Goals"
    : isHabitGoalsView
      ? "HGoals"
      : map.activeSpecId === ALL_SPECS
        ? isHabitsMode
          ? "Habits"
          : "Everything"
        : activeSpecObj?.name ?? "Everything";

  const renderSpecTab = (spec: Spec) => {
    const p = specProgress(map, spec.id);
    const isDragging = draggingSpecId === spec.id;
    const isOver = dragOverSpecKey === spec.id;
    return (
      <button
        type="button"
        key={spec.id}
        draggable
        className={`spec-tab${map.activeSpecId === spec.id ? " active" : ""}${
          isDragging ? " dragging" : ""
        }${isOver ? " drag-over" : ""}`}
        style={
          map.activeSpecId === spec.id
            ? { ["--accent" as string]: spec.accent }
            : undefined
        }
        onClick={() => onSpecTabClick(spec.id)}
        onDoubleClick={(e) => {
          e.preventDefault();
          setSpecTarget(spec);
        }}
        onDragStart={(e) => onSpecDragStart(e, spec.id)}
        onDragEnd={onSpecDragEnd}
        onDragOver={(e) => onSpecDragOver(e, spec.id)}
        onDragLeave={() => {
          if (dragOverSpecKey === spec.id) setDragOverSpecKey(null);
        }}
        onDrop={(e) => onSpecDrop(e, spec.id)}
        title={`${spec.name} — drag to reorder, double-click to edit`}
      >
        <div className="tab-icon">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={resolveIcon(spec.icon)} alt="" draggable={false} />
        </div>
        <span>{spec.name}</span>
        <span className="tab-points">
          {p.done}/{p.total}
        </span>
      </button>
    );
  };

  return (
    <main className="relative z-10 h-screen flex flex-col overflow-hidden">
      <header className="steel-panel app-header" title={hint}>
        <div className="app-left">
          <button
            type="button"
            className={`mode-toggle ${isHabitsMode ? "is-habits" : "is-goals"}`}
            onClick={toggleBoardMode}
            title={
              isHabitsMode
                ? "Habits — click to switch to Goals"
                : "Goals — click to switch to Habits"
            }
            aria-label={
              isHabitsMode ? "Switch to Goals mode" : "Switch to Habits mode"
            }
          >
            {isHabitsMode ? "H" : "G"}
          </button>
          <nav className="app-icons" aria-label="Board tools">
            <IconBtn
              title={editMode ? "Names shown — click to hide" : "Show every name"}
              on={editMode}
              onClick={() => setEditMode((v) => !v)}
            >
              <PencilIcon />
            </IconBtn>
            <IconBtn title="Add box" onClick={() => addNode("item")}>
              <BoxIcon />
            </IconBtn>
            <IconBtn title="Add group" onClick={() => addNode("group")}>
              <GroupIcon />
            </IconBtn>
            <IconBtn title="Add subgroup" onClick={() => addNode("subgroup")}>
              <SubgroupIcon />
            </IconBtn>
            <IconBtn title="Add set" onClick={() => addNode("set")}>
              <SetIcon />
            </IconBtn>
            <span className="icon-rule" />
            <IconBtn title="Organize" onClick={organize}>
              <OrganizeIcon />
            </IconBtn>
            <IconBtn title="Export tree" onClick={doExport}>
              <ExportIcon />
            </IconBtn>
            <IconBtn
              title="Import tree"
              onClick={() => fileRef.current?.click()}
            >
              <ImportIcon />
            </IconBtn>
            <IconBtn title="Export icons" onClick={() => void doExportIcons()}>
              <ExportIconsIcon />
            </IconBtn>
            <IconBtn
              title="Import icons"
              onClick={() => iconPackRef.current?.click()}
            >
              <ImportIconsIcon />
            </IconBtn>
            <IconBtn
              title="Reset to default tree"
              onClick={() => {
                if (
                  confirm(
                    "Reset to the default life talent tree? Your current board will be lost."
                  )
                ) {
                  setMap(createDefaultMap());
                  setViewEpoch((n) => n + 1);
                }
              }}
            >
              <ResetIcon />
            </IconBtn>
          </nav>
        </div>

        <div ref={specScrollRef} className="app-specs">
          <button
            type="button"
            className={`spec-tab ${map.activeSpecId === ALL_SPECS ? "active" : ""}${
              dragOverSpecKey === "start" ? " drag-over" : ""
            }`}
            onClick={() => selectSpec(ALL_SPECS)}
            onDragOver={(e) => onSpecDragOver(e, "start")}
            onDragLeave={() => {
              if (dragOverSpecKey === "start") setDragOverSpecKey(null);
            }}
            onDrop={(e) => onSpecDrop(e, "start")}
            title="Show every specialization — drop a spec here to put it first"
          >
            <span>{isHabitsMode ? "All Habits" : "All"}</span>
            <span className="tab-points">{modeItemCount}</span>
          </button>
          <button
            type="button"
            className={`spec-tab ${isHabitsMode ? "habit-goals" : "goals"} ${
              isModeGoalsView ? "active" : ""
            }`}
            onClick={() => selectSpec(modeGoalsId)}
            title={
              isHabitsMode
                ? "Unfinished habit goals, grouped by set, subgroup, or group"
                : "Unfinished achievement goals"
            }
            style={
              isModeGoalsView
                ? { ["--accent" as string]: modeGoalsSpec.accent }
                : undefined
            }
          >
            <div className="tab-icon">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={resolveIcon(modeGoalsSpec.icon)} alt="" />
            </div>
            <span>{isHabitsMode ? "HGoals" : "Goals"}</span>
            <span className="tab-points">{modeGoalCount}</span>
          </button>
          {(isHabitsMode ? habitTabSpecs(map) : modeSpecs).map(renderSpecTab)}
          <button
            type="button"
            className={`spec-tab${dragOverSpecKey === "end" ? " drag-over" : ""}`}
            onClick={addSpec}
            onDragOver={(e) => onSpecDragOver(e, "end")}
            onDragLeave={() => {
              if (dragOverSpecKey === "end") setDragOverSpecKey(null);
            }}
            onDrop={(e) => onSpecDrop(e, "end")}
            title="Add a specialization — drop a spec here to move it last"
            style={{ color: "var(--gold)" }}
          >
            +
          </button>
        </div>
      </header>

      <section className="steel-panel gold-trim rivets app-board">
        <span className="rivet-b" />
        <span className="rivet-c" />
        <StarCanvas
          nodes={visibleNodes}
          edges={visibleEdges}
          specs={
            isGoalsView
              ? [GOALS_SPEC]
              : isHabitGoalsView
                ? [HABIT_GOALS_SPEC]
                : modeSpecs
          }
          title={centerTitle}
          anchorHub={
            (!isHabitsMode && map.activeSpecId === ALL_SPECS) || isAnyGoalsView
          }
          showLabels={editMode}
          onEditNode={openEditNode}
          onCreateLinked={createLinkedBox}
          onConnect={connectNodes}
          onCut={cutLine}
          onMoveNodes={moveNodes}
          onUpdateNodes={updateNodes}
          onApplyPositions={applyPositions}
          canUndo={canUndoLayout}
          onUndo={undoLayout}
          onDeleteEdge={deleteEdge}
          onDeleteNode={deleteNode}
          viewEpoch={viewEpoch}
        />
      </section>

      <input
        ref={fileRef}
        type="file"
        accept="application/json"
        className="hidden"
        onChange={onImportFile}
      />
      <input
        ref={iconPackRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => void onImportIcons(e)}
      />

      {target && (
        <NodeEditorModal
          draft={target.node}
          isNew={target.isNew}
          specs={
            modeSpecs.some((s) => s.id === target.node.specId)
              ? modeSpecs
              : [
                  ...modeSpecs,
                  ...specs.filter((s) => s.id === target.node.specId),
                ]
          }
          libraryIcons={uploadedIcons}
          onSave={saveNode}
          onDelete={deleteNode}
          onClose={() => setTarget(null)}
        />
      )}
      {specTarget && (
        <SpecEditorModal
          spec={specTarget}
          libraryIcons={uploadedIcons}
          canDelete={
            specs.length > 1 && !isHabitOverviewSpec(map, specTarget)
          }
          onSave={saveSpec}
          onDelete={deleteSpec}
          onClose={() => setSpecTarget(null)}
        />
      )}
    </main>
  );
}

function IconBtn({
  title,
  on,
  onClick,
  children,
}: {
  title: string;
  on?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={`btn-icon ${on ? "is-on" : ""}`}
      title={title}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Ico({ children }: { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

function PencilIcon() {
  return (
    <Ico>
      <path d="M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z" />
      <path d="M10 4l2 2" />
    </Ico>
  );
}

function BoxIcon() {
  return (
    <Ico>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.2" />
      <path d="M8 5.5v5M5.5 8h5" />
    </Ico>
  );
}

function GroupIcon() {
  return (
    <Ico>
      <rect x="2" y="3.5" width="8" height="6.5" rx="1" />
      <rect x="6" y="6.5" width="8" height="6.5" rx="1" />
    </Ico>
  );
}

function SubgroupIcon() {
  return (
    <Ico>
      <rect x="2" y="2.5" width="12" height="11" rx="1.2" />
      <rect x="4.5" y="6" width="7" height="5" rx="0.8" />
    </Ico>
  );
}

function SetIcon() {
  return (
    <Ico>
      <rect x="3" y="5" width="10" height="6" rx="1" />
    </Ico>
  );
}

function OrganizeIcon() {
  return (
    <Ico>
      <rect x="2.5" y="2.5" width="4" height="4" rx="0.6" />
      <rect x="9.5" y="2.5" width="4" height="4" rx="0.6" />
      <rect x="2.5" y="9.5" width="4" height="4" rx="0.6" />
      <rect x="9.5" y="9.5" width="4" height="4" rx="0.6" />
    </Ico>
  );
}

function ExportIcon() {
  return (
    <Ico>
      <path d="M8 3.5v7" />
      <path d="M5 6l3-3 3 3" />
      <path d="M3.5 12.5h9" />
    </Ico>
  );
}

function ImportIcon() {
  return (
    <Ico>
      <path d="M8 3.5v7" />
      <path d="M5 8.5l3 3 3-3" />
      <path d="M3.5 12.5h9" />
    </Ico>
  );
}

function ExportIconsIcon() {
  return (
    <Ico>
      <rect x="2.5" y="5.5" width="7" height="7" rx="1" />
      <path d="M11 3.5v4" />
      <path d="M9.2 5.2L11 3.5l1.8 1.7" />
    </Ico>
  );
}

function ImportIconsIcon() {
  return (
    <Ico>
      <rect x="2.5" y="5.5" width="7" height="7" rx="1" />
      <path d="M11 7.5v4" />
      <path d="M9.2 9.8L11 11.5l1.8-1.7" />
    </Ico>
  );
}

function ResetIcon() {
  return (
    <Ico>
      <path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2" />
      <path d="M3.5 3.5v3h3" />
    </Ico>
  );
}

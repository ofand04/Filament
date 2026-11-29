import { create } from "zustand";
import {
  defaultSize,
  fitCamera,
  halfExtents,
  MIN_ZOOM,
  MAX_ZOOM,
  snap,
  uid,
} from "@/lib/brainstorm/geometry";
import { boardFromTemplate, INITIAL_ACTIVE, INITIAL_BOARDS } from "@/lib/brainstorm/templates";
import { restoreBase, withFit } from "@/lib/brainstorm/fit";
import { pickCell, relayoutLogic } from "@/lib/brainstorm/layout";
import { notify } from "@/lib/notice";
import { BOARD_DEFAULTS, IMAGE_SIDE, MAX_TEXT, TONES } from "@/lib/brainstorm/types";
import { isHex } from "@/lib/brainstorm/color";
import type {
  Arrow,
  ArrowStyle,
  Boundary,
  Board,
  Camera,
  Idea,
  Mode,
  Port,
  Selection,
  Shape,
  Template,
  Tone,
  Tool,
} from "@/lib/brainstorm/types";

const STORAGE_KEY = "filament.boards.v1";
const MAX_HIST = 50;

type Snap = { ideas: Idea[]; arrows: Arrow[]; boundaries: Boundary[] };
type Hist = { past: Snap[]; future: Snap[] };

type Persisted = { activeId: string; boards: Board[] };

export type StudioState = {
  boards: Board[];
  activeId: string;
  tool: Tool;
  toolBeforeSpace: Tool | null;
  selection: Selection;
  linkDraft: { fromId: string; fromPort: Port } | null;
  freeShape: Shape;
  gesture: boolean;
  history: Record<string, Hist>;
  hydrate: () => void;
  active: () => Board;
  setTool: (tool: Tool) => void;
  holdPan: (down: boolean) => void;
  select: (selection: Selection) => void;
  setLinkDraft: (draft: { fromId: string; fromPort: Port } | null) => void;
  setFreeShape: (shape: Shape) => void;
  setCamera: (camera: Camera) => void;
  nudgeCamera: (dx: number, dy: number) => void;
  zoomAt: (clientX: number, clientY: number, nextZoom: number, rect: DOMRect) => void;
  fit: (view: { w: number; h: number }) => void;
  beginGesture: () => void;
  endGesture: () => void;
  addIdea: (x: number, y: number, shape?: Shape, text?: string) => string;
  addPicture: (x: number, y: number, image: string, imageW?: number, imageH?: number) => string;
  setPictureDimensions: (id: string, imageW: number, imageH: number) => void;
  addBoundary: (shape: Shape, x1: number, y1: number, x2: number, y2: number) => string;
  refitAll: () => void;
  moveIdea: (id: string, x: number, y: number) => void;
  resizeIdea: (id: string, w: number, h: number) => void;
  moveBoundary: (id: string, x: number, y: number) => void;
  resizeBoundary: (id: string, w: number, h: number) => void;
  updateIdea: (id: string, patch: Partial<Pick<Idea, "text" | "tone" | "shape">>) => void;
  addArrow: (fromId: string, fromPort: Port, toId: string, toPort: Port) => void;
  updateArrow: (id: string, patch: Partial<Pick<Arrow, "label" | "color" | "control1" | "control2">>) => void;
  setMode: (mode: Mode, view: { w: number; h: number }) => void;
  setGuides: (grid: boolean) => void;
  setArrowStyle: (style: ArrowStyle) => void;
  setBackground: (color: string) => void;
  importBoard: (board: Board) => void;
  deleteSelection: () => void;
  setTemplate: (template: Template, view: { w: number; h: number }) => void;
  newBoard: (template: Template, view: { w: number; h: number }) => void;
  renameBoard: (name: string) => void;
  duplicateBoard: () => void;
  deleteBoard: () => void;
  undo: () => void;
  redo: () => void;
};

function snapshot(board: Board): Snap {
  return {
    ideas: board.ideas.map((idea) => ({ ...idea })),
    arrows: board.arrows.map((arrow) => ({ ...arrow })),
    boundaries: (board.boundaries ?? []).map((boundary) => ({ ...boundary })),
  };
}

function pushHist(past: Snap[], snap: Snap): Snap[] {
  const next = [...past, snap];
  if (next.length > MAX_HIST) next.shift();
  return next;
}

function currentBoard(state: Pick<StudioState, "boards" | "activeId">): Board {
  return state.boards.find((board) => board.id === state.activeId) ?? state.boards[0];
}

function isPort(value: unknown): value is Port {
  return value === "n" || value === "e" || value === "s" || value === "w";
}

function isShape(value: unknown): value is Shape {
  return value === "box" || value === "circle";
}

function isTone(value: unknown): value is Tone {
  return TONES.some((tone) => tone.id === value);
}

function isPicture(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("data:image/") && value.length < 4_000_000;
}

function isPoint(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== "object") return false;
  const point = value as { x?: unknown; y?: unknown };
  return typeof point.x === "number" && Number.isFinite(point.x) && typeof point.y === "number" && Number.isFinite(point.y);
}

const BOUNDARY_PAD = 18;

function boundaryContains(boundary: Boundary, idea: Idea, pad = BOUNDARY_PAD): boolean {
  const { hx, hy } = halfExtents(idea);
  if (boundary.shape === "circle") {
    const radius = Math.min(boundary.w, boundary.h) / 2 - pad;
    const reach = idea.shape === "circle" ? idea.w / 2 : Math.hypot(hx, hy);
    return radius >= reach && Math.hypot(idea.x - boundary.x, idea.y - boundary.y) + reach <= radius;
  }
  const left = boundary.x - boundary.w / 2 + pad;
  const right = boundary.x + boundary.w / 2 - pad;
  const top = boundary.y - boundary.h / 2 + pad;
  const bottom = boundary.y + boundary.h / 2 - pad;
  return idea.x - hx >= left && idea.x + hx <= right && idea.y - hy >= top && idea.y + hy <= bottom;
}

function clampIntoBoundary(boundary: Boundary, idea: Idea): { x: number; y: number } {
  const { hx, hy } = halfExtents(idea);
  if (boundary.shape === "circle") {
    const frameRadius = Math.max(0, Math.min(boundary.w, boundary.h) / 2 - BOUNDARY_PAD);
    const reach = idea.shape === "circle" ? idea.w / 2 : Math.hypot(hx, hy);
    const maxDistance = Math.max(0, frameRadius - reach);
    const dx = idea.x - boundary.x;
    const dy = idea.y - boundary.y;
    const distance = Math.hypot(dx, dy);
    if (distance <= maxDistance || distance === 0) return { x: idea.x, y: idea.y };
    const scale = maxDistance / distance;
    return { x: boundary.x + dx * scale, y: boundary.y + dy * scale };
  }
  const minX = boundary.x - boundary.w / 2 + BOUNDARY_PAD + hx;
  const maxX = boundary.x + boundary.w / 2 - BOUNDARY_PAD - hx;
  const minY = boundary.y - boundary.h / 2 + BOUNDARY_PAD + hy;
  const maxY = boundary.y + boundary.h / 2 - BOUNDARY_PAD - hy;
  return {
    x: minX <= maxX ? Math.min(maxX, Math.max(minX, idea.x)) : boundary.x,
    y: minY <= maxY ? Math.min(maxY, Math.max(minY, idea.y)) : boundary.y,
  };
}

function growBoundaryToFit(boundary: Boundary, idea: Idea): Boundary {
  const { hx, hy } = halfExtents(idea);
  if (boundary.shape === "circle") {
    const reach = idea.shape === "circle" ? idea.w / 2 : Math.hypot(hx, hy);
    const diameter = Math.max(boundary.w, boundary.h, 2 * (Math.hypot(idea.x - boundary.x, idea.y - boundary.y) + reach + BOUNDARY_PAD));
    return { ...boundary, w: diameter, h: diameter };
  }
  return {
    ...boundary,
    w: Math.max(boundary.w, 2 * (Math.abs(idea.x - boundary.x) + hx + BOUNDARY_PAD)),
    h: Math.max(boundary.h, 2 * (Math.abs(idea.y - boundary.y) + hy + BOUNDARY_PAD)),
  };
}

function containingBoundary(idea: Idea, boundaries: Boundary[]): Boundary | undefined {
  return boundaries
    .filter((boundary) => boundaryContains(boundary, idea))
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}

function fitBoardIdeas(ideas: Idea[], mode: Mode, boundaries: Boundary[] = []): Idea[] {
  const fitted = ideas.map((idea) => {
    const sized = withFit(idea);
    if (sized.boundaryId) return sized;
    const owner = containingBoundary(sized, boundaries);
    return owner ? { ...sized, boundaryId: owner.id } : sized;
  });
  if (mode !== "logic") return fitted;
  const fixed = fitted.filter((idea) => Boolean(idea.boundaryId));
  const movable = fitted.filter((idea) => !idea.boundaryId);
  const arranged = relayoutLogic(movable, fixed);
  const byId = new Map<string, Idea>();
  for (const idea of arranged) byId.set(idea.id, idea);
  return fitted.map((idea) => {
    if (idea.boundaryId) return idea;
    const positioned = byId.get(idea.id) ?? idea;
    const owner = containingBoundary(positioned, boundaries);
    return owner ? { ...positioned, boundaryId: owner.id } : positioned;
  });
}

function fitBoardBoundaries(boundaries: Boundary[], ideas: Idea[]): Boundary[] {
  let fitted = boundaries;
  for (const idea of ideas) {
    if (!idea.boundaryId) continue;
    fitted = fitted.map((boundary) =>
      boundary.id === idea.boundaryId ? growBoundaryToFit(boundary, idea) : boundary,
    );
  }
  return fitted;
}

function isTemplate(value: unknown): value is Template {
  return value === "free" || value === "boxes" || value === "circles" || value === "tree";
}

export function sanitize(data: unknown): Persisted | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as { activeId?: unknown; boards?: unknown };
  if (!Array.isArray(raw.boards)) return null;
  const boards: Board[] = [];
  for (const item of raw.boards) {
    if (!item || typeof item !== "object") continue;
    const b = item as Partial<Board>;
    if (typeof b.id !== "string" || typeof b.name !== "string") continue;
    const ideas: Idea[] = [];
    if (Array.isArray(b.ideas)) {
      for (const node of b.ideas) {
        if (!node || typeof node !== "object") continue;
        const n = node as Partial<Idea>;
        if (typeof n.id !== "string" || !isShape(n.shape) || !isTone(n.tone)) continue;
        if (typeof n.x !== "number" || typeof n.y !== "number") continue;
        ideas.push({
          id: n.id,
          x: n.x,
          y: n.y,
          w: typeof n.w === "number" ? n.w : defaultSize(n.shape).w,
          h: typeof n.h === "number" ? n.h : defaultSize(n.shape).h,
          text: typeof n.text === "string" ? n.text.slice(0, MAX_TEXT) : "",
          shape: n.shape,
          tone: n.tone,
          ...(isPicture(n.image) ? { image: n.image } : {}),
          ...(typeof n.imageW === "number" && n.imageW > 0 ? { imageW: n.imageW } : {}),
          ...(typeof n.imageH === "number" && n.imageH > 0 ? { imageH: n.imageH } : {}),
          ...(typeof n.boundaryId === "string" ? { boundaryId: n.boundaryId } : {}),
          ...(typeof n.baseW === "number" && typeof n.baseH === "number"
            ? { baseW: n.baseW, baseH: n.baseH }
            : {}),
        });
      }
    }
    const ids = new Set(ideas.map((idea) => idea.id));
    const boundaries: Boundary[] = [];
    if (Array.isArray(b.boundaries)) {
      for (const item of b.boundaries) {
        if (!item || typeof item !== "object") continue;
        const boundary = item as Partial<Boundary>;
        if (
          typeof boundary.id === "string" &&
          isShape(boundary.shape) &&
          typeof boundary.x === "number" &&
          typeof boundary.y === "number" &&
          typeof boundary.w === "number" &&
          typeof boundary.h === "number" &&
          boundary.w >= 48 &&
          boundary.h >= 48
        ) {
          boundaries.push({
            id: boundary.id,
            shape: boundary.shape,
            x: boundary.x,
            y: boundary.y,
            w: boundary.w,
            h: boundary.h,
          });
        }
      }
    }
    const boundaryIds = new Set(boundaries.map((boundary) => boundary.id));
    for (const idea of ideas) {
      if (idea.boundaryId && !boundaryIds.has(idea.boundaryId)) delete idea.boundaryId;
    }
    const arrows: Arrow[] = [];
    if (Array.isArray(b.arrows)) {
      for (const link of b.arrows) {
        if (!link || typeof link !== "object") continue;
        const a = link as Partial<Arrow>;
        if (typeof a.id !== "string" || typeof a.fromId !== "string" || typeof a.toId !== "string") continue;
        if (!ids.has(a.fromId) || !ids.has(a.toId) || !isPort(a.fromPort) || !isPort(a.toPort)) continue;
        arrows.push({
          id: a.id,
          fromId: a.fromId,
          toId: a.toId,
          fromPort: a.fromPort,
          toPort: a.toPort,
          label: typeof a.label === "string" ? a.label.slice(0, 48) : "",
          ...(isHex(a.color) ? { color: a.color } : {}),
          ...(isPoint(a.control1) ? { control1: { x: a.control1.x, y: a.control1.y } } : {}),
          ...(isPoint(a.control2) ? { control2: { x: a.control2.x, y: a.control2.y } } : {}),
        });
      }
    }
    const cam = b.camera;
    boards.push({
      id: b.id,
      name: b.name.slice(0, 60) || "Untitled",
      template: isTemplate(b.template) ? b.template : "free",
      ideas,
      arrows,
      boundaries,
      camera: {
        x: cam && typeof cam.x === "number" ? cam.x : 0,
        y: cam && typeof cam.y === "number" ? cam.y : 0,
        zoom: cam && typeof cam.zoom === "number" ? cam.zoom : 1,
      },
      mode: b.mode === "logic" ? "logic" : BOARD_DEFAULTS.mode,
      grid: b.grid === true,
      arrowStyle: b.arrowStyle === "3d" ? "3d" : BOARD_DEFAULTS.arrowStyle,
      background: isHex(b.background) ? b.background : BOARD_DEFAULTS.background,
    });
  }
  if (!boards.length) return null;
  const activeId = typeof raw.activeId === "string" && boards.some((b) => b.id === raw.activeId)
    ? raw.activeId
    : boards[0].id;
  return { activeId, boards };
}

function viewSize(): { w: number; h: number } {
  if (typeof window === "undefined") return { w: 1280, h: 800 };
  return { w: window.innerWidth, h: window.innerHeight };
}

function nextName(template: Template, boards: Board[]): string {
  const base =
    template === "free"
      ? "Free board"
      : template === "boxes"
        ? "Box map"
        : template === "circles"
          ? "Circle map"
          : "Tree map";
  const names = new Set(boards.map((board) => board.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

function shapeFor(template: Template, freeShape: Shape): Shape {
  if (template === "circles") return "circle";
  if (template === "boxes") return "box";
  return freeShape;
}

function convertIdea(idea: Idea, template: Template): Idea {
  if (idea.image) return idea;
  if (template === "circles") {
    const d = Math.max(idea.w, idea.h, 120);
    return { ...idea, shape: "circle", w: d, h: d };
  }
  if (template === "boxes" || template === "tree") {
    return {
      ...idea,
      shape: "box",
      w: Math.max(idea.shape === "circle" ? idea.w + 48 : idea.w, 180),
      h: idea.shape === "circle" ? 108 : Math.max(idea.h, 96),
    };
  }
  return idea;
}

export const useStudio = create<StudioState>((set, get) => {
  function mutate(record: boolean, fn: (board: Board) => Board) {
    const state = get();
    const board = currentBoard(state);
    let history = state.history;
    if (record && !state.gesture) {
      const prev = history[board.id] ?? { past: [], future: [] };
      history = {
        ...history,
        [board.id]: { past: pushHist(prev.past, snapshot(board)), future: [] },
      };
    }
    set({
      history,
      boards: state.boards.map((item) => (item.id === board.id ? fn(item) : item)),
    });
  }

  function patchBoard(patch: Partial<Board>) {
    const state = get();
    set({
      boards: state.boards.map((item) => (item.id === state.activeId ? { ...item, ...patch } : item)),
    });
  }

  return {
    boards: INITIAL_BOARDS,
    activeId: INITIAL_ACTIVE,
    tool: "select",
    toolBeforeSpace: null,
    selection: null,
    linkDraft: null,
    freeShape: "box",
    gesture: false,
    history: {},

    hydrate: () => {
      try {
        const parsed = sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? ""));
        if (!parsed) return;
        set({
          boards: parsed.boards,
          activeId: parsed.activeId,
          selection: null,
          linkDraft: null,
          history: {},
          gesture: false,
        });
        get().refitAll();
      } catch {
        /* keep the welcome board */
      }
    },

    active: () => currentBoard(get()),

    setTool: (tool) => set({ tool, linkDraft: tool === "link" ? get().linkDraft : null }),

    holdPan: (down) => {
      if (down) {
        if (get().toolBeforeSpace) return;
        set({ toolBeforeSpace: get().tool, tool: "pan" });
        return;
      }
      const prev = get().toolBeforeSpace;
      if (!prev) return;
      set({ tool: prev, toolBeforeSpace: null });
    },

    select: (selection) => set({ selection }),

    setLinkDraft: (linkDraft) => set({ linkDraft }),

    setFreeShape: (freeShape) => set({ freeShape }),

    setCamera: (camera) => {
      const state = get();
      set({
        boards: state.boards.map((board) =>
          board.id === state.activeId ? { ...board, camera } : board,
        ),
      });
    },

    nudgeCamera: (dx, dy) => {
      const board = currentBoard(get());
      get().setCamera({ ...board.camera, x: board.camera.x + dx, y: board.camera.y + dy });
    },

    zoomAt: (clientX, clientY, nextZoom, rect) => {
      const board = currentBoard(get());
      const cam = board.camera;
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom));
      const sx = clientX - rect.left - rect.width / 2;
      const sy = clientY - rect.top - rect.height / 2;
      const worldX = cam.x + sx / cam.zoom;
      const worldY = cam.y + sy / cam.zoom;
      get().setCamera({
        zoom,
        x: worldX - sx / zoom,
        y: worldY - sy / zoom,
      });
    },

    fit: (view) => {
      const board = currentBoard(get());
      const bounds = [
        ...board.ideas,
        ...(board.boundaries ?? []).map((boundary) => ({ ...boundary, text: "", tone: "paper" as Tone })),
      ];
      get().setCamera(fitCamera(bounds, view));
    },

    beginGesture: () => {
      const state = get();
      if (state.gesture) return;
      const board = currentBoard(state);
      const prev = state.history[board.id] ?? { past: [], future: [] };
      set({
        gesture: true,
        history: {
          ...state.history,
          [board.id]: { past: pushHist(prev.past, snapshot(board)), future: [] },
        },
      });
    },

    endGesture: () => set({ gesture: false }),

    addIdea: (x, y, shape, text = "") => {
      const state = get();
      const board = currentBoard(state);
      const nextShape = shape ?? shapeFor(board.template, state.freeShape);
      const size = defaultSize(nextShape);
      const base = withFit({
        id: "",
        x,
        y,
        ...size,
        text: text.slice(0, MAX_TEXT),
        shape: nextShape,
        tone: "paper",
      });
      const spot = board.mode === "logic"
        ? pickCell(board.ideas, null, x, y, base)
        : { x: snap(x), y: snap(y) };
      const id = uid();
      const tone: Tone = board.ideas.length % 5 === 4 ? "copper" : board.ideas.length % 2 ? "sand" : "paper";
      const idea: Idea = { ...base, id, x: spot.x, y: spot.y, tone };
      const owner = containingBoundary(idea, board.boundaries ?? []);
      if (owner) idea.boundaryId = owner.id;
      mutate(true, (current) => ({
        ...current,
        ideas: [...current.ideas, idea],
      }));
      set({ selection: { kind: "idea", id }, tool: "select" });
      return id;
    },

    addPicture: (x, y, image, imageW = IMAGE_SIDE, imageH = IMAGE_SIDE) => {
      const state = get();
      const board = currentBoard(state);
      const maxSide = board.mode === "logic" ? 136 : IMAGE_SIDE;
      const scale = Math.min(1, maxSide / Math.max(imageW, imageH));
      const w = imageW * scale;
      const h = imageH * scale;
      const base: Idea = {
        id: "",
        x,
        y,
        w,
        h,
        text: "",
        shape: "box",
        tone: "ink",
        image,
        imageW,
        imageH,
      };
      const spot = board.mode === "logic"
        ? pickCell(board.ideas, null, x, y, base)
        : { x: snap(x), y: snap(y) };
      const id = uid();
      const idea: Idea = { ...base, id, x: spot.x, y: spot.y };
      const owner = containingBoundary(idea, board.boundaries ?? []);
      if (owner) idea.boundaryId = owner.id;
      mutate(true, (current) => ({
        ...current,
        ideas: [...current.ideas, idea],
      }));
      set({ selection: { kind: "idea", id }, tool: "select" });
      return id;
    },

    setPictureDimensions: (id, imageW, imageH) => {
      if (!Number.isFinite(imageW) || !Number.isFinite(imageH) || imageW <= 0 || imageH <= 0) return;
      mutate(false, (board) => {
        const updated = board.ideas.map((idea) => {
          if (idea.id !== id || !idea.image || (idea.imageW && idea.imageH)) return idea;
          return { ...idea, imageW, imageH };
        });
        const ideas = fitBoardIdeas(updated, board.mode, board.boundaries ?? []);
        return {
          ...board,
          ideas,
          boundaries: fitBoardBoundaries(board.boundaries ?? [], ideas),
        };
      });
    },

    addBoundary: (shape, x1, y1, x2, y2) => {
      const board = currentBoard(get());
      const dx = Math.max(120, Math.abs(x2 - x1));
      const dy = Math.max(120, Math.abs(y2 - y1));
      const diameter = Math.max(dx, dy);
      const boundary: Boundary = {
        id: uid(),
        shape,
        x: (x1 + x2) / 2,
        y: (y1 + y2) / 2,
        w: shape === "circle" ? diameter : dx,
        h: shape === "circle" ? diameter : dy,
      };
      const boundaries = [...(board.boundaries ?? []), boundary];
      const ideas = board.ideas.map((idea) => {
        if (!boundaryContains(boundary, idea)) return idea;
        return { ...idea, boundaryId: boundary.id };
      });
      mutate(true, (current) => ({ ...current, boundaries, ideas }));
      set({ selection: { kind: "boundary", id: boundary.id }, tool: "select" });
      return boundary.id;
    },

    refitAll: () => {
      const state = get();
      set({
        boards: state.boards.map((board) => {
          const ideas = fitBoardIdeas(board.ideas, board.mode, board.boundaries ?? []);
          return {
            ...board,
            ideas,
            boundaries: fitBoardBoundaries(board.boundaries ?? [], ideas),
          };
        }),
      });
    },

    moveIdea: (id, x, y) => {
      mutate(false, (board) => ({
        ...board,
        ideas: board.ideas.map((idea) => {
          if (idea.id !== id) return idea;
          const spot = board.mode === "logic"
            ? pickCell(board.ideas, id, x, y, idea)
            : { x: snap(x), y: snap(y) };
          const moved = { ...idea, x: spot.x, y: spot.y };
          const boundaries = board.boundaries ?? [];
          const owner = idea.boundaryId
            ? boundaries.find((boundary) => boundary.id === idea.boundaryId)
            : containingBoundary(moved, boundaries);
          if (!owner) return { ...moved, boundaryId: undefined };
          const contained = clampIntoBoundary(owner, moved);
          return { ...moved, ...contained, boundaryId: owner.id };
        }),
      }));
    },

    resizeIdea: (id, w, h) => {
      const board = currentBoard(get());
      if (board.mode !== "free") return;
      mutate(false, (current) => {
        let resized: Idea | undefined;
        const ideas = current.ideas.map((idea) => {
          if (idea.id !== id) return idea;
          let nextW = Math.max(72, w);
          let nextH = Math.max(72, h);
          if (idea.shape === "circle") nextW = nextH = Math.max(nextW, nextH);
          if (idea.image && idea.shape === "box") {
            const ratio = idea.imageW && idea.imageH ? idea.imageW / idea.imageH : idea.w / idea.h;
            if (ratio >= 1) {
              nextW = Math.max(48, Math.min(w, h * ratio));
              nextH = nextW / ratio;
            } else {
              nextH = Math.max(48, Math.min(h, w / ratio));
              nextW = nextH * ratio;
            }
          }
          resized = withFit({ ...idea, w: nextW, h: nextH, baseW: nextW, baseH: nextH });
          return resized;
        });
        let boundaries = current.boundaries ?? [];
        if (resized?.boundaryId) {
          boundaries = boundaries.map((boundary) =>
            boundary.id === resized!.boundaryId ? growBoundaryToFit(boundary, resized!) : boundary,
          );
        }
        return { ...current, ideas, boundaries };
      });
    },

    moveBoundary: (id, x, y) => {
      mutate(false, (board) => {
        const boundary = (board.boundaries ?? []).find((item) => item.id === id);
        if (!boundary) return board;
        const dx = snap(x) - boundary.x;
        const dy = snap(y) - boundary.y;
        return {
          ...board,
          boundaries: (board.boundaries ?? []).map((item) =>
            item.id === id ? { ...item, x: item.x + dx, y: item.y + dy } : item,
          ),
          ideas: board.ideas.map((idea) =>
            idea.boundaryId === id ? { ...idea, x: idea.x + dx, y: idea.y + dy } : idea,
          ),
        };
      });
    },

    resizeBoundary: (id, w, h) => {
      mutate(false, (board) => {
        const current = (board.boundaries ?? []).find((item) => item.id === id);
        if (!current) return board;
        let next: Boundary = {
          ...current,
          w: Math.max(120, w),
          h: Math.max(120, h),
        };
        if (next.shape === "circle") next = { ...next, w: Math.max(next.w, next.h), h: Math.max(next.w, next.h) };
        for (const idea of board.ideas) {
          if (idea.boundaryId === id) next = growBoundaryToFit(next, idea);
        }
        return {
          ...board,
          boundaries: (board.boundaries ?? []).map((item) => item.id === id ? next : item),
        };
      });
    },

    updateIdea: (id, patch) => {
      mutate(!get().gesture, (board) => {
        const updated = board.ideas.map((idea) => {
          if (idea.id !== id) return idea;
          const flat = restoreBase(idea);
          const next: Idea = { ...flat, ...patch };
          if (patch.text != null) next.text = patch.text.slice(0, MAX_TEXT);
          if (patch.shape === "circle") {
            const d = Math.max(flat.w, flat.h);
            next.w = d;
            next.h = d;
            next.baseW = d;
            next.baseH = d;
          }
          if (patch.shape === "box" && flat.shape === "circle") {
            if (flat.image) {
              const ratio = flat.imageW && flat.imageH ? flat.imageW / flat.imageH : 1;
              const side = Math.max(flat.w, flat.h);
              next.w = ratio >= 1 ? side : side * ratio;
              next.h = ratio >= 1 ? side / ratio : side;
            } else {
              next.w = Math.max(flat.w + 48, 180);
              next.h = 108;
            }
            next.baseW = next.w;
            next.baseH = next.h;
          }
          delete next.full;
          return withFit(next);
        });
        const ideas = fitBoardIdeas(updated, board.mode, board.boundaries ?? []);
        return {
          ...board,
          ideas,
          boundaries: fitBoardBoundaries(board.boundaries ?? [], ideas),
        };
      });
    },

    addArrow: (fromId, fromPort, toId, toPort) => {
      if (fromId === toId) {
        set({ linkDraft: null });
        return;
      }
      const board = currentBoard(get());
      const existing = board.arrows.find(
        (arrow) =>
          arrow.fromId === fromId &&
          arrow.toId === toId &&
          arrow.fromPort === fromPort &&
          arrow.toPort === toPort,
      );
      if (existing) {
        set({ selection: { kind: "arrow", id: existing.id }, linkDraft: null, tool: "select" });
        return;
      }
      const id = uid();
      mutate(true, (current) => ({
        ...current,
        arrows: [...current.arrows, { id, fromId, toId, fromPort, toPort, label: "" }],
      }));
      set({ selection: { kind: "arrow", id }, linkDraft: null, tool: "select" });
    },

    updateArrow: (id, patch) => {
      mutate(!get().gesture, (board) => ({
        ...board,
        arrows: board.arrows.map((arrow) =>
          arrow.id === id
            ? { ...arrow, ...patch, label: (patch.label ?? arrow.label).slice(0, 48) }
            : arrow,
        ),
      }));
    },

    deleteSelection: () => {
      const state = get();
      const selection = state.selection;
      if (!selection) return;
      if (selection.kind === "idea") {
        mutate(true, (board) => ({
          ...board,
          ideas: board.ideas.filter((idea) => idea.id !== selection.id),
          arrows: board.arrows.filter(
            (arrow) => arrow.fromId !== selection.id && arrow.toId !== selection.id,
          ),
        }));
      } else if (selection.kind === "arrow") {
        mutate(true, (board) => ({
          ...board,
          arrows: board.arrows.filter((arrow) => arrow.id !== selection.id),
        }));
      } else {
        mutate(true, (board) => ({
          ...board,
          boundaries: (board.boundaries ?? []).filter((boundary) => boundary.id !== selection.id),
          ideas: board.ideas.map((idea) =>
            idea.boundaryId === selection.id ? { ...idea, boundaryId: undefined } : idea,
          ),
        }));
      }
      set({ selection: null, linkDraft: null });
    },

    setTemplate: (template, view) => {
      const state = get();
      const board = currentBoard(state);
      if (board.ideas.length === 0 && template !== "free") {
        const seeded = boardFromTemplate(template, board.name === "Untitled" ? nextName(template, state.boards.filter((item) => item.id !== board.id)) : board.name, view);
        const seededIdeas = fitBoardIdeas(seeded.ideas, board.mode, board.boundaries ?? []);
        mutate(true, (current) => ({
          ...current,
          template,
          name: seeded.name,
          ideas: seededIdeas,
          arrows: seeded.arrows,
          boundaries: fitBoardBoundaries(current.boundaries ?? [], seededIdeas),
          camera: board.mode === "logic" ? fitCamera(seededIdeas, view) : seeded.camera,
        }));
        set({ selection: null, linkDraft: null, freeShape: template === "circles" ? "circle" : "box" });
        return;
      }
      mutate(true, (current) => {
        const converted = current.ideas.map((idea) => convertIdea(restoreBase(idea), template));
        const ideas = fitBoardIdeas(converted, current.mode, current.boundaries ?? []);
        return {
          ...current,
          template,
          ideas,
          boundaries: fitBoardBoundaries(current.boundaries ?? [], ideas),
        };
      });
      set({
        freeShape: template === "circles" ? "circle" : template === "free" ? state.freeShape : "box",
        linkDraft: null,
      });
    },

    newBoard: (template, view) => {
      const state = get();
      const name = nextName(template, state.boards);
      const raw = template === "free"
        ? { ...boardFromTemplate("free", name, view), id: uid() }
        : boardFromTemplate(template, name, view);
      const fitted = fitBoardIdeas(raw.ideas, raw.mode, raw.boundaries ?? []);
      const boundaries = fitBoardBoundaries(raw.boundaries ?? [], fitted);
      const board: Board = {
        ...raw,
        ideas: fitted,
        boundaries,
      };
      set({
        boards: [...state.boards, board],
        activeId: board.id,
        selection: null,
        linkDraft: null,
        tool: "select",
        freeShape: template === "circles" ? "circle" : "box",
      });
    },

    renameBoard: (name) => {
      const trimmed = name.slice(0, 60);
      const state = get();
      set({
        boards: state.boards.map((board) =>
          board.id === state.activeId ? { ...board, name: trimmed || board.name } : board,
        ),
      });
    },

    duplicateBoard: () => {
      const state = get();
      const board = currentBoard(state);
      const names = new Set(state.boards.map((item) => item.name));
      let name = `${board.name} copy`;
      let n = 2;
      while (names.has(name)) {
        name = `${board.name} copy ${n}`;
        n += 1;
      }
      const copy: Board = {
        ...structuredClone(board),
        id: uid(),
        name: name.slice(0, 60),
      };
      set({
        boards: [...state.boards, copy],
        activeId: copy.id,
        selection: null,
        linkDraft: null,
      });
    },

    deleteBoard: () => {
      const state = get();
      if (state.boards.length <= 1) {
        mutate(true, (board) => ({
          ...board,
          ideas: [],
          arrows: [],
          boundaries: [],
          template: "free",
          camera: { x: 0, y: 0, zoom: 1 },
        }));
        set({ selection: null, linkDraft: null });
        return;
      }
      const boards = state.boards.filter((board) => board.id !== state.activeId);
      set({
        boards,
        activeId: boards[0].id,
        selection: null,
        linkDraft: null,
      });
    },

    setMode: (mode, view) => {
      if (currentBoard(get()).mode === mode) return;
      mutate(true, (board) => {
        const ideas = fitBoardIdeas(board.ideas, mode, board.boundaries ?? []);
        const boundaries = fitBoardBoundaries(board.boundaries ?? [], ideas);
        const bounds = [
          ...ideas,
          ...boundaries.map((boundary) => ({ ...boundary, text: "", tone: "paper" as Tone })),
        ];
        return { ...board, mode, ideas, boundaries, camera: fitCamera(bounds, view) };
      });
    },

    setGuides: (grid) => patchBoard({ grid }),
    setArrowStyle: (arrowStyle) => patchBoard({ arrowStyle }),
    setBackground: (color) => patchBoard({ background: color === "" || isHex(color) ? color : "" }),

    importBoard: (board) => {
      const state = get();
      const names = new Set(state.boards.map((item) => item.name));
      let name = board.name;
      let n = 2;
      while (names.has(name)) {
        name = `${board.name} ${n}`;
        n += 1;
      }
      const parsed = sanitize(JSON.parse(JSON.stringify(board)));
      const imported = parsed?.boards.find((item) => item.id === board.id) ?? board;
      const copy: Board = {
        ...imported,
        id: uid(),
        name: name.slice(0, 60),
        boundaries: imported.boundaries ?? [],
        ideas: fitBoardIdeas(imported.ideas, imported.mode, imported.boundaries ?? []),
      };
      copy.boundaries = fitBoardBoundaries(copy.boundaries ?? [], copy.ideas);
      set({
        boards: [...state.boards, copy],
        activeId: copy.id,
        selection: null,
        linkDraft: null,
        tool: "select",
      });
    },

    undo: () => {
      const state = get();
      const board = currentBoard(state);
      const hist = state.history[board.id];
      if (!hist || hist.past.length === 0) return;
      const snap = hist.past[hist.past.length - 1];
      set({
        gesture: false,
        selection: null,
        linkDraft: null,
        history: {
          ...state.history,
          [board.id]: {
            past: hist.past.slice(0, -1),
            future: [...hist.future, snapshot(board)],
          },
        },
        boards: state.boards.map((item) =>
          item.id === board.id
            ? { ...item, ideas: snap.ideas, arrows: snap.arrows, boundaries: snap.boundaries }
            : item,
        ),
      });
    },

    redo: () => {
      const state = get();
      const board = currentBoard(state);
      const hist = state.history[board.id];
      if (!hist || hist.future.length === 0) return;
      const snap = hist.future[hist.future.length - 1];
      set({
        gesture: false,
        selection: null,
        linkDraft: null,
        history: {
          ...state.history,
          [board.id]: {
            past: [...hist.past, snapshot(board)],
            future: hist.future.slice(0, -1),
          },
        },
        boards: state.boards.map((item) =>
          item.id === board.id
            ? { ...item, ideas: snap.ideas, arrows: snap.arrows, boundaries: snap.boundaries }
            : item,
        ),
      });
    },
  };
});

let lastStorageWarning = 0;

export function persistStudio(state: Pick<StudioState, "boards" | "activeId">) {
  try {
    const payload: Persisted = { activeId: state.activeId, boards: state.boards };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    const now = Date.now();
    if (now - lastStorageWarning > 15000) {
      lastStorageWarning = now;
      notify("Storage is full - recent changes may be lost on restart. Remove a picture or a saved work.");
    }
  }
}

export function readView(): { w: number; h: number } {
  return viewSize();
}

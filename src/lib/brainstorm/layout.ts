import type { Idea } from "@/lib/brainstorm/types";
import { withFit } from "@/lib/brainstorm/fit";

/** Logic mode: one lattice with collision spacing based on each node's fitted size. */
export const LOGIC_CELL = { w: 248, h: 168 };
/** Outline drawn for each slot when guide lines are on. */
export const GUIDE_SLOT = { w: LOGIC_CELL.w - 32, h: LOGIC_CELL.h - 32 };

/** Nearest free lattice slot (world center) to the given point. */
export function pickCell(
  ideas: Pick<Idea, "id" | "x" | "y" | "w" | "h" | "shape">[],
  selfId: string | null,
  x: number,
  y: number,
  size: { w: number; h: number; shape?: Idea["shape"] } = { w: 200, h: 104, shape: "box" },
): { x: number; y: number } {
  const fx = x / LOGIC_CELL.w;
  const fy = y / LOGIC_CELL.h;
  const bx = Math.round(fx);
  const by = Math.round(fy);
  let best: { cx: number; cy: number } | null = null;
  let bestDist = Infinity;
  let bestRing = 0;
  for (let ring = 0; ring <= 40; ring++) {
    if (best && ring > bestRing + 1) break;
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const cx = bx + dx;
        const cy = by + dy;
        const px = cx * LOGIC_CELL.w;
        const py = cy * LOGIC_CELL.h;
        const hw = size.w / 2 + 20;
        const hh = (size.shape === "circle" ? size.w : size.h) / 2 + 20;
        const collides = ideas.some((idea) => {
          if (idea.id === selfId) return false;
          const ihw = idea.w / 2 + 20;
          const ihh = (idea.shape === "circle" ? idea.w : idea.h) / 2 + 20;
          return Math.abs(px - idea.x) < hw + ihw && Math.abs(py - idea.y) < hh + ihh;
        });
        if (collides) continue;
        const dist = (cx - fx) ** 2 + (cy - fy) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = { cx, cy };
          bestRing = ring;
        }
      }
    }
  }
  const cell = best ?? { cx: bx, cy: by };
  return { x: cell.cx * LOGIC_CELL.w, y: cell.cy * LOGIC_CELL.h };
}

/** Keep Logic-mode nodes on the lattice while retaining their content-fitted dimensions. */
export function relayoutLogic(ideas: Idea[], fixed: Idea[] = []): Idea[] {
  const order = [...ideas].sort((a, b) => Math.round(a.y / 40) - Math.round(b.y / 40) || a.x - b.x);
  const placed: Idea[] = fixed.map((idea) => withFit(idea));
  for (const original of order) {
    const idea = withFit(original);
    const spot = pickCell(placed, idea.id, idea.x, idea.y, idea);
    const next: Idea = { ...idea, x: spot.x, y: spot.y };
    placed.push(next);
  }
  const byId = new Map<string, Idea>();
  for (const idea of placed) byId.set(idea.id, idea);
  return ideas.map((idea) => byId.get(idea.id) ?? idea);
}

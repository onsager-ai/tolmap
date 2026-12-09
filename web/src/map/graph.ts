import type { MapDistrictDetail } from "@bindings/MapDistrictDetail";
import type { MapDocument } from "@/types";
import { D_, FI } from "./geometry";

export type AdjMap = Pick<ReadonlyMap<number, number[]>, "get">;

export function buildAdj(doc: Pick<MapDocument, "E">): { adj: AdjMap; radj: AdjMap } {
  const adj = new Map<number, number[]>();
  const radj = new Map<number, number[]>();
  for (const [a, b] of doc.E) {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a)!.push(b);
    if (!radj.has(b)) radj.set(b, []);
    radj.get(b)!.push(a);
  }
  return { adj, radj };
}

const pieceAdjacency = new WeakMap<MapDistrictDetail, ReturnType<typeof buildAdj>>();

/** A piece's imports include both endpoints' districts. Merge a file's
 * neighbours on demand, in the same district/edge order as the document. */
export function buildPieceAdjacency(pieces: readonly MapDistrictDetail[]): ReturnType<typeof buildAdj> {
  const lookup = (direction: "adj" | "radj"): AdjMap => {
    const merged = new Map<number, number[] | undefined>();
    return {
      get(file) {
        if (!merged.has(file)) {
          const neighbours = new Set<number>();
          for (const piece of pieces) {
            if (!(file in piece.files)) continue;
            let adjacency = pieceAdjacency.get(piece);
            if (!adjacency) {
              adjacency = buildAdj({ E: piece.edges });
              pieceAdjacency.set(piece, adjacency);
            }
            for (const neighbour of adjacency[direction].get(file) ?? []) neighbours.add(neighbour);
          }
          merged.set(file, neighbours.size ? [...neighbours] : undefined);
        }
        return merged.get(file);
      },
    };
  };
  return { adj: lookup("adj"), radj: lookup("radj") };
}

function bfs(from: number, to: number, graph: AdjMap): number[] | null {
  if (from === to) return [from];
  const prev = new Map<number, number>([[from, -1]]);
  const q = [from];
  for (let h = 0; h < q.length; h++) {
    const cur = q[h];
    for (const nx of graph.get(cur) ?? []) {
      if (prev.has(nx)) continue;
      prev.set(nx, cur);
      if (nx === to) {
        const p = [to];
        let c = cur;
        while (c !== -1) {
          p.push(c);
          c = prev.get(c)!;
        }
        return p.reverse();
      }
      q.push(nx);
    }
  }
  return null;
}

// Lenses resolve computed hops with a Rust port of this (src/lens.rs `Routes`);
// change one and change the other (tests/lens.rs pins the shared cases).
export type RouteKind = "imports" | "imported-by" | "undirected";
export interface Route {
  path: number[];
  kind: RouteKind;
}

/** Directed BFS a→b, then b→a (reported as "imported-by"), then an
 * undirected fallback. Order matters: a directed path is always preferred
 * over an undirected one even when the undirected one is shorter, because
 * the direction is the fact worth stating. */
export function findRoute(doc: MapDocument, adj: AdjMap, a: number, b: number): Route | null {
  let p = bfs(a, b, adj);
  if (p) return { path: p, kind: "imports" };
  p = bfs(b, a, adj);
  if (p) return { path: p.slice().reverse(), kind: "imported-by" };
  const und = new Map<number, number[]>();
  for (const [x, y] of doc.E) {
    if (!und.has(x)) und.set(x, []);
    und.get(x)!.push(y);
    if (!und.has(y)) und.set(y, []);
    und.get(y)!.push(x);
  }
  p = bfs(a, b, und);
  return p ? { path: p, kind: "undirected" } : null;
}

export interface RankedEdge {
  j: number;
  dir: "out" | "in";
}

/** File `i`'s direct import neighbours (`adj` = out, i.e. files `i`
 * imports; `radj` = in, i.e. files that import `i`), ranked by neighbour
 * fan-in and capped -- shared by MapRenderer's hover preview, its
 * persistent selection links, and SelectionPanel's "links: showing N of M"
 * line, so none of the three can drift from what the others draw or state.
 * The schema has no literal per-edge weight (`doc.E` is bare `[from, to]`
 * pairs); a neighbour's own fan-in (`FI`) is the existing structural-
 * importance proxy this codebase already uses elsewhere (file-dot
 * prominence order, `pipeline.rs`'s hub-landmark pick), so truncation keeps
 * the neighbours most likely to matter rather than an arbitrary `doc.E`-
 * order prefix. `total` is the UNCAPPED degree -- callers that need "is
 * this file connected to anything" or a full dim/highlight set should read
 * `adj.get(i)`/`radj.get(i)` directly rather than this capped `shown`. */
export function rankedNeighbours(doc: MapDocument, adj: AdjMap, radj: AdjMap, i: number, cap: number): { shown: RankedEdge[]; total: number } {
  const edges: RankedEdge[] = [
    ...(adj.get(i) ?? []).map((j): RankedEdge => ({ j, dir: "out" })),
    ...(radj.get(i) ?? []).map((j): RankedEdge => ({ j, dir: "in" })),
  ];
  edges.sort((a, b) => FI(doc, b.j) - FI(doc, a.j) || a.j - b.j);
  return { shown: edges.slice(0, cap), total: edges.length };
}

export interface Blast {
  set: Set<number>;
  files: number[];
  districts: Set<number>;
}

/** Which files reference symbol `selSym` of file `sel`, and how many
 * districts that reaches. Blast radius and modularity "agree, independently"
 * (finding 6) — this is the number the map can state that an IDE cannot. */
export function computeBlast(doc: MapDocument, sel: number | null, selSym: number | null): Blast | null {
  if (selSym == null || sel == null || !doc.U) return null;
  const refs = doc.U[`${sel}:${selSym}`];
  if (!refs || !refs.length) return null;
  const ds = new Set(refs.map((j) => D_(doc, j)));
  return { set: new Set(refs), files: refs, districts: ds };
}

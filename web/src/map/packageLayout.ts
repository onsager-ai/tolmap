import type { MapDistrictDetail } from "@bindings/MapDistrictDetail";
import type { District, MapDocument, NodeRow } from "@/types";
import { D_, districtClass, districtWorldArea, mixTowardCanvas } from "./geometry";

export const PACKAGE_GROUP_LIMIT = 10;
export const PACKAGE_OTHER_COLOR = "var(--dim)";
const DISTRICT_PATH_LIMIT = 5;
const DISTRICT_REFINE_MIN_SHARE = 0.15;
const DISTRICT_SPLIT_MIN_COVERAGE = 0.8;

export interface PackageGroup {
  path: string | null;
  count: number;
  color: string;
  other: boolean;
}

export interface PackageGrouping {
  depth: number;
  groups: readonly PackageGroup[];
  /** The package path assigned to each file at this grouping depth. Overview
   * rows use the same assignments as the renderer, including its collapsed
   * "other" bucket, rather than parsing paths a second way. */
  filePackages: readonly string[];
  /** One already-resolved colour per file. MapRenderer only indexes this
   * array in its dot loop; it never splits or walks a file path per paint. */
  fileColors: readonly string[];
}

export interface DirectoryNode {
  name: string;
  path: string;
  count: number;
  children: readonly DirectoryNode[];
}

export interface DistrictPathRow {
  path: string | null;
  count: number;
  share: number;
  other: boolean;
}

export interface FolderLabel {
  district: number;
  path: string;
  x: number;
  y: number;
  worldSide: number;
  longText: string;
  shortText: string;
}

export interface PackageLayout {
  autoDepth: number;
  minDepth: number;
  maxDepth: number;
  groupings: ReadonlyMap<number, PackageGrouping>;
  directoryRoots: readonly DirectoryNode[];
  directories: readonly DirectoryNode[];
  filesByDirectory: ReadonlyMap<string, ReadonlySet<number>>;
  islandOnlyDirectories: ReadonlySet<string>;
  districtPaths: ReadonlyMap<number, readonly DistrictPathRow[]>;
  folderLabels: readonly FolderLabel[];
  unconnectedFiles: readonly number[];
  unconnectedGroups: readonly { path: string; files: readonly number[] }[];
}

interface MutableDirectoryNode {
  name: string;
  path: string;
  count: number;
  children: Map<string, MutableDirectoryNode>;
}

function directoryParts(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.slice(0, -1);
}

function commonPrefixLength(paths: readonly (readonly string[])[]): number {
  if (paths.length === 0) return 0;
  let length = 0;
  while (paths.every((parts) => length < parts.length && parts[length] === paths[0][length])) length++;
  return length;
}

function compareText(a: string, b: string): number {
  // Package rank decides colour, so ordering must not depend on the host's
  // locale. Plain code-point order is deterministic everywhere JS runs.
  return a < b ? -1 : a > b ? 1 : 0;
}

let packagePalette: string[] | null = null;

/** Issue #82 "chrome follows the theme": this module's own copy of
 * geometry.ts's cache-invalidation problem (see that file's
 * invalidateColourCache doc comment) -- `--p0..--p9` resolve once and stick
 * until this is called. lib/theme.ts calls both invalidators together on
 * every theme change; MapView.tsx also rebuilds `packageLayout` itself on a
 * theme change (its own `useMemo` dependency), which is what actually gets
 * this module to call packageColor() again with the now-cleared cache. */
export function invalidatePackageColourCache(): void {
  packagePalette = null;
}

function packageColor(index: number): string {
  // Package groups have their own categorical palette: district hues carry
  // spatial meaning and reusing them made unrelated package ranks look the
  // same. Groups are ranked deterministically by count then path.
  //
  // Owner feedback (issue #82, "layer brightness"): this used to be the raw
  // `var(--pN)` custom property, applied at full strength -- unlike the
  // district layer's own hues, which districtColor() already mixes toward
  // `--canvas` at LAYER_SURFACE_MIX (geometry.ts). That made layer p read
  // measurably brighter than every other layer on the same canvas (most
  // visibly `--p1: #ffc247` in dark mode). Resolving the custom property
  // here and mixing it through the exact same geometry.ts helper gives every
  // layer's top colour the same brightness, in both themes -- this file
  // still owns which path gets which INDEX (the categorical assignment,
  // ranked by count then path), geometry.ts still owns the one "how bright
  // does a map colour get to be" rule.
  if (!packagePalette) {
    const style = getComputedStyle(document.documentElement);
    packagePalette = Array.from({ length: PACKAGE_GROUP_LIMIT }, (_, i) =>
      mixTowardCanvas(style.getPropertyValue(`--p${i}`).trim()));
  }
  return packagePalette[index];
}

function packagePath(parts: readonly string[], depth: number): string {
  return parts.slice(0, depth).join("/") || ".";
}

function makeGrouping(fileParts: readonly (readonly string[])[], depth: number): PackageGrouping {
  const counts = new Map<string, number>();
  const paths = fileParts.map((parts) => packagePath(parts, depth));
  paths.forEach(path => counts.set(path, (counts.get(path) ?? 0) + 1));

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
  const shown = ranked.slice(0, PACKAGE_GROUP_LIMIT);
  const shownIndex = new Map(shown.map(([path], index) => [path, index]));
  const groups: PackageGroup[] = shown.map(([path, count], index) => ({
    path,
    count,
    color: packageColor(index),
    other: false,
  }));
  if (ranked.length > PACKAGE_GROUP_LIMIT) {
    groups.push({
      path: null,
      count: ranked.slice(PACKAGE_GROUP_LIMIT).reduce((sum, [, count]) => sum + count, 0),
      color: PACKAGE_OTHER_COLOR,
      other: true,
    });
  }
  return {
    depth,
    groups,
    filePackages: paths,
    fileColors: paths.map((path) => {
      const index = shownIndex.get(path);
      return index == null ? PACKAGE_OTHER_COLOR : groups[index].color;
    }),
  };
}

function freezeTree(node: MutableDirectoryNode): DirectoryNode {
  return {
    name: node.name,
    path: node.path,
    count: node.count,
    children: [...node.children.values()]
      .sort((a, b) => b.count - a.count || compareText(a.path, b.path))
      .map(freezeTree),
  };
}

interface BreakdownBucket {
  path: string;
  parts: readonly string[];
  members: readonly number[];
}

function breakdownBucket(members: readonly number[], fileParts: readonly (readonly string[])[]): BreakdownBucket {
  const memberPaths = members.map((index) => fileParts[index]);
  const prefix = commonPrefixLength(memberPaths);
  const parts = memberPaths[0].slice(0, prefix);
  return { path: parts.join("/") || ".", parts, members };
}

/** Split one already-compressed row at its next directory boundary. Files
 * directly in the row's directory cannot become a narrower, non-overlapping
 * folder highlight, so the caller folds them into the non-tappable `other`
 * count. A one-child chain is deliberately not a split: breakdownBucket()
 * already extended the row through that chain to its longest common prefix. */
function splitBreakdownBucket(
  row: BreakdownBucket,
  fileParts: readonly (readonly string[])[],
): { children: BreakdownBucket[]; directCount: number } | null {
  const childMembers = new Map<string, number[]>();
  let directCount = 0;
  for (const index of row.members) {
    const child = fileParts[index][row.parts.length];
    if (child == null) {
      directCount++;
      continue;
    }
    const members = childMembers.get(child);
    if (members) members.push(index);
    else childMembers.set(child, [index]);
  }
  if (childMembers.size <= 1) return null;
  return {
    children: [...childMembers.values()].map((members) => breakdownBucket(members, fileParts)),
    directCount,
  };
}

/** Begin with the branches at a district's common directory root, extending
 * each through its own single-child chain. Refine large rows only when the
 * five visible rows still represent most of the split parent. Otherwise a
 * wide folder looks like one dominant child while its siblings disappear
 * into `other`. Rows remain disjoint and ranked by file count. */
function districtBreakdown(indices: readonly number[], fileParts: readonly (readonly string[])[]): readonly DistrictPathRow[] {
  if (indices.length === 0) return [];
  const paths = indices.map((index) => fileParts[index]);
  const common = commonPrefixLength(paths);
  const childMembers = new Map<string, number[]>();
  let otherCount = 0;
  for (const index of indices) {
    const parts = fileParts[index];
    const branch = parts[common];
    if (branch == null) {
      otherCount++;
      continue;
    }
    const members = childMembers.get(branch);
    if (members) members.push(index);
    else childMembers.set(branch, [index]);
  }

  let rows = [...childMembers.values()].map((members) => breakdownBucket(members, fileParts));
  // If every file is directly in one non-root directory, that common folder
  // is still a useful row. At repository root it would highlight the whole
  // map, so it remains `other` instead.
  if (rows.length === 0 && common > 0) {
    rows = [breakdownBucket(indices, fileParts)];
    otherCount = 0;
  }

  const rankRows = () => rows.sort((a, b) => b.members.length - a.members.length || compareText(a.path, b.path));
  rankRows();
  if (rows.length > DISTRICT_PATH_LIMIT) {
    otherCount += rows.slice(DISTRICT_PATH_LIMIT).reduce((sum, row) => sum + row.members.length, 0);
    rows = rows.slice(0, DISTRICT_PATH_LIMIT);
  }
  if (otherCount > (rows[0]?.members.length ?? 0)) {
    // Even the first partition can be wider than the card. Keep its common
    // parent in that case, including the repository root if necessary.
    rows = [breakdownBucket(indices, fileParts)];
    otherCount = 0;
  }

  while (true) {
    const candidates = rows
      .map((row) => ({ row, split: splitBreakdownBucket(row, fileParts) }))
      .filter((candidate): candidate is { row: BreakdownBucket; split: NonNullable<typeof candidate.split> } => candidate.split != null)
      .sort((a, b) => b.row.members.length - a.row.members.length || compareText(a.row.path, b.row.path));
    let accepted = false;
    for (const { row, split } of candidates) {
      if (row.members.length / indices.length < DISTRICT_REFINE_MIN_SHARE) break;
      const ranked = rows.filter((existing) => existing !== row).concat(split.children)
        .sort((a, b) => b.members.length - a.members.length || compareText(a.path, b.path));
      const shown = ranked.slice(0, DISTRICT_PATH_LIMIT);
      const visibleChildren = new Set(shown);
      const covered = split.children.reduce((sum, child) => sum + (visibleChildren.has(child) ? child.members.length : 0), 0);
      if (covered / row.members.length < DISTRICT_SPLIT_MIN_COVERAGE) continue;
      const nextOther = otherCount + split.directCount +
        ranked.slice(DISTRICT_PATH_LIMIT).reduce((sum, hidden) => sum + hidden.members.length, 0);
      if (nextOther > shown[0].members.length) continue;
      rows = shown;
      otherCount = nextOther;
      accepted = true;
      break;
    }
    if (!accepted) break;
  }

  const shown: DistrictPathRow[] = rows
    .map((row) => ({
      path: row.path,
      count: row.members.length,
      share: Math.round((row.members.length / indices.length) * 1000) / 10,
      other: false,
    }))
    .sort((a, b) => b.count - a.count || compareText(a.path ?? "", b.path ?? ""));
  // "other" is a remainder, not a folder: it always goes last, even when it
  // ties or outranks a small named row.
  if (otherCount > 0)
    shown.push({ path: null, count: otherCount, share: Math.round((otherCount / indices.length) * 1000) / 10, other: true });
  return shown;
}

function districtFolderLabels(
  district: number,
  geometry: District,
  rows: readonly DistrictPathRow[],
  indices: readonly number[],
  pathAt: (index: number) => string,
  nodeAt: (index: number) => NodeRow,
): FolderLabel[] {
  if (districtClass(geometry) !== "mainland") return [];
  const worldSide = Math.sqrt(districtWorldArea(geometry));
  const labels: FolderLabel[] = [];
  const median = (values: readonly number[]) => (values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2;
  for (const row of rows.filter((entry) => !entry.other && entry.count / indices.length >= 0.08).slice(0, 4)) {
    const path = row.path!;
    const prefix = `${path}/`;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const i of indices) {
      if (path !== "." && !pathAt(i).startsWith(prefix)) continue;
      const [, x, y] = nodeAt(i);
      xs.push(x);
      ys.push(y);
    }
    if (!xs.length) continue;
    xs.sort((a, b) => a - b);
    ys.sort((a, b) => a - b);
    const parts = path.split("/");
    labels.push({ district, path, x: median(xs), y: median(ys), worldSide,
      longText: parts.slice(-2).join("/").toLowerCase() + "/",
      shortText: parts.at(-1)!.toLowerCase() + "/" });
  }
  return labels;
}

/** All package/directory derivation for one document. MapView memoises this
 * by document reference, and every renderer/component consumer receives
 * these arrays, maps and sets directly rather than re-walking `F`. */
export function buildPackageLayout(doc: MapDocument, loaded?: ReadonlySet<number>): PackageLayout {
  const fileParts: string[][] = [];
  doc.F.forEach((path, index) => {
    if (!loaded || loaded.has(D_(doc, index))) fileParts[index] = directoryParts(path);
  });
  const maxDepth = fileParts.reduce((depth, parts) => Math.max(depth, parts.length), 1);
  const commonRootDepth = commonPrefixLength(fileParts.filter(() => true));
  const minDepth = Math.min(maxDepth, commonRootDepth + 1);
  const groupings = new Map<number, PackageGrouping>();
  for (let depth = minDepth; depth <= maxDepth; depth++) groupings.set(depth, makeGrouping(fileParts, depth));

  let autoDepth = minDepth;
  while (autoDepth < maxDepth && (groupings.get(autoDepth)?.groups.length ?? 0) < 3) autoDepth++;

  const roots = new Map<string, MutableDirectoryNode>();
  const directoryMembers = new Map<string, number[]>();
  directoryMembers.set(".", fileParts.flatMap((_, index) => [index]));
  for (let index = 0; index < fileParts.length; index++) {
    const parts = fileParts[index];
    if (!parts) continue;
    let children = roots;
    let prefix = "";
    for (const name of parts) {
      prefix = prefix ? `${prefix}/${name}` : name;
      let node = children.get(name);
      if (!node) {
        node = { name, path: prefix, count: 0, children: new Map() };
        children.set(name, node);
      }
      node.count++;
      const members = directoryMembers.get(prefix);
      if (members) members.push(index);
      else directoryMembers.set(prefix, [index]);
      children = node.children;
    }
  }
  const directoryRoots = [...roots.values()]
    .sort((a, b) => b.count - a.count || compareText(a.path, b.path))
    .map(freezeTree);
  const directories: DirectoryNode[] = [];
  const visit = (node: DirectoryNode) => {
    directories.push(node);
    node.children.forEach(visit);
  };
  directoryRoots.forEach(visit);
  const filesByDirectory = new Map<string, ReadonlySet<number>>(
    [...directoryMembers].map(([path, members]) => [path, new Set(members)]),
  );
  // Island-fade precedence is path-derived state too. Resolve it once here,
  // rather than scanning a possibly-thousand-file folder on every SVG paint.
  const islandOnlyDirectories = new Set(
    [...directoryMembers]
      .filter(([, members]) =>
        members.every((index) => districtClass(doc.districts[String(D_(doc, index))]) === "island"),
      )
      .map(([path]) => path),
  );

  const membersByDistrict = new Map<number, number[]>();
  for (let index = 0; index < doc.N.length; index++) {
    if (!fileParts[index]) continue;
    const district = D_(doc, index);
    const members = membersByDistrict.get(district);
    if (members) members.push(index);
    else membersByDistrict.set(district, [index]);
  }
  const districtPaths = new Map<number, readonly DistrictPathRow[]>();
  const folderLabels: FolderLabel[] = [];
  for (const [district, indices] of membersByDistrict) {
    const rows = districtBreakdown(indices, fileParts);
    districtPaths.set(district, rows);
    folderLabels.push(...districtFolderLabels(district, doc.districts[district], rows, indices,
      (i) => doc.F[i], (i) => doc.N[i]));
  }
  const unconnectedFiles = doc.N.flatMap((row, i) =>
    fileParts[i] && districtClass(doc.districts[String(row[0])]) === "unconnected" ? [i] : []);
  const groups = new Map<string, number[]>();
  for (const i of unconnectedFiles) {
    const path = doc.F[i].split("/").slice(0, -1).join("/") || ".";
    const files = groups.get(path) ?? [];
    files.push(i);
    groups.set(path, files);
  }
  const unconnectedGroups = [...groups].sort((a, b) => b[1].length - a[1].length || compareText(a[0], b[0]))
    .map(([path, files]) => ({ path, files }));

  return {
    autoDepth,
    minDepth,
    maxDepth,
    groupings,
    directoryRoots,
    directories,
    filesByDirectory,
    islandOnlyDirectories,
    districtPaths,
    folderLabels,
    unconnectedFiles,
    unconnectedGroups,
  };
}

const emptyGrouping: PackageGrouping = { depth: 1, groups: [], filePackages: [], fileColors: [] };
export const EMPTY_PACKAGE_LAYOUT: PackageLayout = {
  autoDepth: 1, minDepth: 1, maxDepth: 1, groupings: new Map([[1, emptyGrouping]]),
  directoryRoots: [], directories: [], filesByDirectory: new Map(), islandOnlyDirectories: new Set(),
  districtPaths: new Map(), folderLabels: [], unconnectedFiles: [], unconnectedGroups: [],
};
const pieceLayouts = new WeakMap<MapDistrictDetail, { paths: readonly DistrictPathRow[]; labels: FolderLabel[] }>();

/** The streamed District layer needs folder breakdowns for its cards and labels.
 * Folders and the other layers already request the whole document. */
export function buildPiecePackageLayout(
  districts: ReadonlyMap<number, MapDistrictDetail>,
  geometry: MapDocument["districts"],
): PackageLayout {
  const districtPaths = new Map<number, readonly DistrictPathRow[]>();
  const folderLabels: FolderLabel[] = [];
  for (const [district, piece] of districts) {
    let layout = pieceLayouts.get(piece);
    if (!layout) {
      const files = Object.values(piece.files).filter(({ node }) => node[0] === district);
      const parts = files.map(({ path }) => directoryParts(path));
      const indices = parts.map((_, i) => i);
      const paths = districtBreakdown(indices, parts);
      const labels = districtFolderLabels(district, geometry[district], paths, indices,
        (i) => files[i].path, (i) => files[i].node);
      layout = { paths, labels };
      pieceLayouts.set(piece, layout);
    }
    districtPaths.set(district, layout.paths);
    folderLabels.push(...layout.labels);
  }
  return { ...EMPTY_PACKAGE_LAYOUT, districtPaths, folderLabels };
}

export function formatDirectory(path: string): string {
  return path === "." ? "(repo root)" : `${path}/`;
}

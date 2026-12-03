import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MapCanvas, type MapCanvasHandle } from "@/map/MapCanvas";
import { districtIndexDistrictIds } from "@/map/districtIndex";
import { D_, symbolsOf } from "@/map/geometry";
import { buildPackageLayout } from "@/map/packageLayout";
import { KIND } from "@/map/constants";
import { KIND_NAMES } from "@/map/symbolCards";
import type { MapDocument } from "@/types";
import "@/index.css";
import { BUNDLE_VERSION, districtReferenceReader, incomingSources, type CuratedDistrict } from "./references";
import "./style.css";

interface MapIndex {
  root: string;
  mapParts: number;
  hierarchical: boolean;
  version: number;
}

type CuratedOverview = MapDocument & {
  bundle_version: number;
  symbol_edge_kinds: string[];
  test_files?: number[];
};

const PART_BYTES = 1024 * 1024;
const MAX_PARTS = 32;

async function loadParts<T>(root: string, name: string, count: number): Promise<T> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PARTS) {
    throw new Error("Invalid map part count");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const text: string[] = [];
  for (let i = 0; i < count; i++) {
    const response = await fetch(`${root}${name}-${i}.part`);
    if (!response.ok || !response.body) throw new Error("Map data unavailable");
    const reader = response.body.getReader();
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PART_BYTES) {
        await reader.cancel();
        throw new Error("Map part exceeds its size limit");
      }
      text.push(decoder.decode(value, { stream: true }));
    }
    if (size === 0 || (i < count - 1 && size !== PART_BYTES)) {
      throw new Error("Incomplete map part");
    }
  }
  text.push(decoder.decode());
  return JSON.parse(text.join("")) as T;
}

type Selection =
  | { district: number }
  | { file: number; symbol?: number; global?: number };

const margins = { left: 14, right: 14, top: 18, bottom: 60 };
const insets = { frame: margins, safe: margins, centreInSafe: true };

function CuratedMap({ doc, index }: { doc: CuratedOverview; index: MapIndex }) {
  const canvas = useRef<MapCanvasHandle>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [districtSymbols, setDistrictSymbols] = useState<ReadonlyMap<number, CuratedDistrict>>(() => new Map());
  const [failedDistricts, setFailedDistricts] = useState<ReadonlySet<number>>(() => new Set());
  const readReferences = useMemo(() => districtReferenceReader(districtSymbols), [districtSymbols]);
  const pending = useRef(new Set<number>());
  const [query, setQuery] = useState("");
  const layout = useMemo(() => buildPackageLayout(doc), [doc]);
  const districts = useMemo(() => districtIndexDistrictIds(doc), [doc]);
  const testFiles = useMemo(() => new Set(doc.test_files), [doc]);
  const testsByDistrict = useMemo(() => {
    const counts = new Map<number, number>();
    for (const file of testFiles) {
      const district = D_(doc, file);
      counts.set(district, (counts.get(district) ?? 0) + 1);
    }
    return counts;
  }, [doc, testFiles]);
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return [];
    const exact = doc.F.findIndex((path) => path.toLowerCase() === term);
    if (exact >= 0) return [exact];
    const rows = [];
    for (let i = 0; i < doc.F.length; i++) {
      if (doc.F[i].toLowerCase().includes(term)) rows.push(i);
      if (rows.length === 20) break;
    }
    return rows;
  }, [doc, query]);
  const file = selected && "file" in selected ? selected.file : null;
  const district = selected && "district" in selected ? selected.district : null;
  const selectedDistrict = file == null ? district : D_(doc, file);
  const symbol = selected && "file" in selected ? selected.symbol ?? null : null;
  const global = selected && "file" in selected ? selected.global ?? null : null;
  const hierSymbol = global == null ? undefined : [...districtSymbols.values()]
    .map((data) => data.symbols[data.symbol_indices.indexOf(global)])
    .find((row) => row !== undefined);
  const legacySymbol = file != null && symbol != null ? symbolsOf(doc, file)[symbol] : undefined;
  const symbolName = hierSymbol?.[1] ?? legacySymbol?.[0];
  const visibleDistrict = selectedDistrict == null ? null : doc.districts[String(selectedDistrict)];
  const landmarks = doc.L.filter(([index]) => selectedDistrict == null || D_(doc, index) === selectedDistrict);
  const districtTests = selectedDistrict == null ? 0 : testsByDistrict.get(selectedDistrict) ?? 0;

  function selectFile(index: number) {
    setSelected({ file: index });
    setQuery("");
    canvas.current?.panTo(index);
  }

  function fileButton(index: number) {
    return (
      <button type="button" onClick={() => selectFile(index)}>
        {doc.F[index]}{testFiles.has(index) && <> <span className="curated-test">Test</span></>}
      </button>
    );
  }

  async function loadDistrict(district: number) {
    if (!index.hierarchical || districtSymbols.has(district) || pending.current.has(district)) return;
    pending.current.add(district);
    setFailedDistricts((failed) => {
      if (!failed.has(district)) return failed;
      const remaining = new Set(failed);
      remaining.delete(district);
      return remaining;
    });
    try {
      const name = `d${district}`;
      const response = await fetch(`${index.root}${name}.json`);
      if (!response.ok) throw new Error("District data unavailable");
      // The curator writes each descriptor as a single ASCII count, even
      // when the district's symbol JSON spans several parts.
      const reader = response.body?.getReader();
      if (!reader) throw new Error("District data unavailable");
      let count = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (count.length + value.byteLength > 2) {
          await reader.cancel();
          throw new Error("Invalid district part count");
        }
        count += new TextDecoder().decode(value);
      }
      if (!/^\d{1,2}$/.test(count)) throw new Error("Invalid district part count");
      const data = await loadParts<Omit<CuratedDistrict, "kinds">>(index.root, name, Number(count));
      if (data.district !== district || data.bundle_version !== BUNDLE_VERSION || "kinds" in data) {
        throw new Error("District data mismatch");
      }
      setDistrictSymbols((loaded) => new Map(loaded).set(district, {
        ...data, kinds: doc.symbol_edge_kinds,
      }));
    } catch {
      setFailedDistricts((failed) => new Set(failed).add(district));
    } finally {
      pending.current.delete(district);
    }
  }

  function selectHierSymbol(index: number) {
    for (const data of districtSymbols.values()) {
      const row = data.symbols[data.symbol_indices.indexOf(index)];
      if (row && data.district === D_(doc, row[0])) {
        setSelected({ file: row[0], global: index });
        for (const source of incomingSources(data, index)) void loadDistrict(source);
        return;
      }
    }
  }

  const landmarkList = landmarks.length > 0 && (
    <>
      <h3 id="curated-landmarks">Landmarks</h3>
      <ul className="curated-items curated-landmarks" aria-labelledby="curated-landmarks">
        {landmarks.map(([index]) => (
          <li key={index}>
            {fileButton(index)}
          </li>
        ))}
      </ul>
    </>
  );

  return (
    <>
      <section className="curated-surface" aria-label="Interactive repository map">
        <MapCanvas
          handleRef={canvas}
          doc={doc}
          testFiles={testFiles}
          geo={index.hierarchical ? "r" : "p"}
          layer="d"
          sel={file}
          selSym={symbol}
          selD={district}
          route={null}
          packageGrouping={layout.groupings.get(layout.autoDepth)!}
          districtPaths={layout.districtPaths}
          folderFiles={null}
          folderOnlyIslands={false}
          folderLabels={layout.folderLabels}
          districtSymbols={districtSymbols}
          districtReferences={readReferences}
          selHSym={global}
          insets={insets}
          callbacks={{
            onSelectDistrict: (id) => setSelected({ district: id }),
            onSelectFile: (index) => setSelected({ file: index }),
            onSelectSymbol: (index, item) => setSelected({ file: index, symbol: item }),
            onSelectHierSymbol: selectHierSymbol,
            onClearSelection: () => setSelected(null),
            onSelectDirectory: () => {},
            onPreviewDirectory: () => {},
            onNeedSymbols: (id) => { void loadDistrict(id); },
          }}
        />
        <div className="curated-controls" aria-label="Map controls">
          <button type="button" onClick={() => canvas.current?.zoomBy(1.4)} aria-label="Zoom in">+</button>
          <button type="button" onClick={() => canvas.current?.zoomBy(1 / 1.4)} aria-label="Zoom out">−</button>
          <button type="button" onClick={() => canvas.current?.fit()}>Fit map</button>
        </div>
      </section>
      <section className="curated-panel" aria-label="Map details">
        <label className="curated-search">
          Find a file
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        {query.trim() && (matches.length > 0 ? (
          <ul className="curated-items" aria-label="Matching files">
            {matches.map((id) => (
              <li key={id}>{fileButton(id)}</li>
            ))}
          </ul>
        ) : <p role="status">No matching files</p>)}
        {failedDistricts.size > 0 && (
          <button type="button" onClick={() => {
            for (const district of failedDistricts) void loadDistrict(district);
          }}>
            Retry loading district symbols
          </button>
        )}
        {selected && (
          <nav className="curated-crumbs" aria-label="Map selection">
            <button type="button" onClick={() => setSelected(null)}>Districts</button>
            {file != null && selectedDistrict != null && (
              <button type="button" onClick={() => setSelected({ district: selectedDistrict })}>District</button>
            )}
            {file != null && symbolName != null && (
              <button type="button" onClick={() => setSelected({ file })}>File</button>
            )}
          </nav>
        )}
        {file != null ? (
          <article aria-label={symbolName == null ? "File details" : "Symbol details"}>
            <h2>{symbolName ?? doc.F[file]}</h2>
            {testFiles.has(file) && <p className="curated-test">Test file</p>}
            {symbolName != null ? (
              <p>{hierSymbol ? KIND_NAMES[hierSymbol[2]] : legacySymbol ? KIND[legacySymbol[1]] : null} · {doc.F[file]}</p>
            ) : (
              <p>{doc.N[file][3]} lines</p>
            )}
          </article>
        ) : visibleDistrict && district != null ? (
          <article aria-label="District details">
            <h2>{doc.names[String(district)]}</h2>
            <p>{visibleDistrict.size} mapped files</p>
            {districtTests > 0 && <p className="curated-test">{districtTests} test {districtTests === 1 ? "file" : "files"}</p>}
            <button type="button" onClick={() => canvas.current?.zoomDistrict(district)}>Zoom to district</button>
            {landmarkList}
          </article>
        ) : (
          <>
            <h2>Districts</h2>
            <ul className="curated-items">
              {districts.map((id) => (
                <li key={id}>
                  <button type="button" onClick={() => {
                    setSelected({ district: id });
                    canvas.current?.panToDistrict(id);
                  }}>{doc.names[String(id)]}</button>
                </li>
              ))}
            </ul>
            {landmarkList}
          </>
        )}
      </section>
    </>
  );
}

const container = document.getElementById("curated-map");
const data = document.getElementById("curated-data");
if (container && data?.textContent) {
  const index = JSON.parse(data.textContent) as MapIndex;
  const root = createRoot(container);
  root.render(<p role="status">Loading map…</p>);
  const showUnavailable = () => root.render(<p role="alert">Map data unavailable. Reload to try again.</p>);
  if (index.version !== BUNDLE_VERSION) {
    showUnavailable();
  } else {
    void loadParts<CuratedOverview>(index.root, "map", index.mapParts).then((doc) => {
      if (doc.bundle_version !== BUNDLE_VERSION) throw new Error("Map version mismatch");
      root.render(<CuratedMap doc={doc} index={index} />);
    }).catch(showUnavailable);
  }
}

import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MapCanvas, type MapCanvasHandle } from "@/map/MapCanvas";
import { districtIndexDistrictIds } from "@/map/districtIndex";
import { D_, symbolsOf } from "@/map/geometry";
import { buildPackageLayout } from "@/map/packageLayout";
import { KIND } from "@/map/constants";
import { KIND_NAMES } from "@/map/symbolCards";
import type { DistrictSymbols, MapDocument } from "@/types";
import "@/index.css";
import "./style.css";

interface Snapshot {
  map: MapDocument;
  symbols: Record<string, DistrictSymbols>;
}

type Selection =
  | { district: number }
  | { file: number; symbol?: number; global?: number };

const margins = { left: 14, right: 14, top: 18, bottom: 60 };
const insets = { frame: margins, safe: margins, centreInSafe: true };

function CuratedMap({ map: doc, symbols }: Snapshot) {
  const canvas = useRef<MapCanvasHandle>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const layout = useMemo(() => buildPackageLayout(doc), [doc]);
  const districts = useMemo(() => districtIndexDistrictIds(doc), [doc]);
  const districtSymbols = useMemo(
    () => new Map(Object.entries(symbols).map(([district, data]) => [Number(district), data])),
    [symbols],
  );
  const file = selected && "file" in selected ? selected.file : null;
  const district = selected && "district" in selected ? selected.district : null;
  const selectedDistrict = file == null ? district : D_(doc, file);
  const symbol = selected && "file" in selected ? selected.symbol ?? null : null;
  const global = selected && "file" in selected ? selected.global ?? null : null;
  const detailSymbols = selectedDistrict == null ? undefined : districtSymbols.get(selectedDistrict);
  const hierSymbol = global == null ? undefined : detailSymbols?.symbols[detailSymbols.symbol_indices.indexOf(global)];
  const legacySymbol = file != null && symbol != null ? symbolsOf(doc, file)[symbol] : undefined;
  const symbolName = hierSymbol?.[1] ?? legacySymbol?.[0];
  const visibleDistrict = selectedDistrict == null ? null : doc.districts[String(selectedDistrict)];
  const landmarks = doc.L.filter(([index]) => selectedDistrict == null || D_(doc, index) === selectedDistrict);

  function selectFile(index: number) {
    setSelected({ file: index });
    canvas.current?.panTo(index);
  }

  function selectHierSymbol(index: number) {
    for (const data of districtSymbols.values()) {
      const row = data.symbols[data.symbol_indices.indexOf(index)];
      if (row) {
        setSelected({ file: row[0], global: index });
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
            <button type="button" onClick={() => selectFile(index)}>{doc.F[index]}</button>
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
          geo={districtSymbols.size > 0 ? "r" : "p"}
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
            onNeedSymbols: () => {},
          }}
        />
        <div className="curated-controls" aria-label="Map controls">
          <button type="button" onClick={() => canvas.current?.zoomBy(1.4)} aria-label="Zoom in">+</button>
          <button type="button" onClick={() => canvas.current?.zoomBy(1 / 1.4)} aria-label="Zoom out">−</button>
          <button type="button" onClick={() => canvas.current?.fit()}>Fit map</button>
        </div>
      </section>
      <section className="curated-panel" aria-label="Map details">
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
  createRoot(container).render(<CuratedMap {...(JSON.parse(data.textContent) as Snapshot)} />);
}

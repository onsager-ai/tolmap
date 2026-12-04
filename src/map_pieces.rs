//! Renderable pieces of a saved map. File and symbol IDs are snapshot-wide.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{BufReader, BufWriter, Write},
    path::Path,
};

use anyhow::{Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use crate::schema::{
    DistrictClass, DistrictSymbols, LandmarkRow, MapDocument, Neighbourhood, NodeRow, SymbolRow,
};

pub(crate) const DIRECTORY: &str = "query-v1";

pub(crate) enum MapPieceQuery {
    Overview,
    Search { q: String },
    District { district: usize },
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MapOverview {
    // The renderer's map header, with only landmark file rows retained separately.
    pub document: MapDocument,
    pub file_count: usize,
    pub map_sha256: String,
    pub flows: Vec<DistrictFlow>,
    pub files: BTreeMap<usize, MapFileDetail>,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DistrictFlow {
    pub a: usize,
    pub b: usize,
    pub ab: usize,
    pub ba: usize,
    pub total: usize,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MapFileDetail {
    pub path: String,
    pub node: NodeRow,
    pub code_lines: Option<usize>,
    pub is_test: bool,
    pub parcel: Option<Vec<[f64; 2]>>,
    pub centroid: Option<[f64; 2]>,
    pub neighbourhood: Option<String>,
    pub symbols: Vec<SymbolRow>,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MapDistrictDetail {
    pub district: usize,
    pub files: BTreeMap<usize, MapFileDetail>,
    pub edges: Vec<[usize; 2]>,
    pub uses: BTreeMap<String, Vec<usize>>,
    pub neighbourhoods: BTreeMap<String, Neighbourhood>,
    pub symbols: Option<DistrictSymbols>,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MapSearchHit {
    pub file: usize,
    pub path: String,
    pub district: usize,
    pub symbol_index: Option<usize>,
    pub symbol: Option<SymbolRow>,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum MapPiece {
    Overview(Box<MapOverview>),
    Search(Vec<MapSearchHit>),
    District(Box<MapDistrictDetail>),
}

#[derive(Serialize, Deserialize)]
pub(crate) struct SearchFile {
    path: String,
    district: usize,
    fanin: f64,
    symbols: Vec<SymbolRow>,
    references: Vec<usize>,
}

impl MapFileDetail {
    fn at(doc: &MapDocument, id: usize, geometry: bool) -> Self {
        let key = id.to_string();
        Self {
            path: doc.files[id].clone(),
            node: doc.nodes[id].clone(),
            code_lines: doc.code_lines.as_ref().map(|rows| rows[id]),
            is_test: doc
                .test_files
                .as_ref()
                .is_some_and(|files| files.contains(&id)),
            parcel: geometry
                .then(|| doc.parcels.as_ref()?.get(&key).cloned())
                .flatten(),
            centroid: doc.footprint_centroids.as_ref().map(|rows| rows[id]),
            neighbourhood: doc
                .file_neighbourhoods
                .as_ref()
                .map(|rows| rows[id].clone()),
            symbols: doc.symbols.get(&key).cloned().unwrap_or_default(),
        }
    }
}

pub(crate) fn overview(doc: &MapDocument, map_sha256: String) -> MapOverview {
    let mut flows = BTreeMap::new();
    for &[from, to] in &doc.edges {
        let from = doc.nodes[from].district();
        let to = doc.nodes[to].district();
        if from == to
            || ![from, to]
                .iter()
                .all(|d| doc.districts[&d.to_string()].class == DistrictClass::Mainland)
        {
            continue;
        }
        let (a, b) = (from.min(to), from.max(to));
        let flow = flows.entry((a, b)).or_insert(DistrictFlow {
            a,
            b,
            ab: 0,
            ba: 0,
            total: 0,
        });
        flow.total += 1;
        if from == a {
            flow.ab += 1;
        } else {
            flow.ba += 1;
        }
    }
    let files = doc
        .landmarks
        .iter()
        .map(|LandmarkRow((id, ..))| {
            let mut file = MapFileDetail::at(doc, *id, false);
            file.symbols.clear();
            (*id, file)
        })
        .collect();
    let document = MapDocument {
        repo: doc.repo.clone(),
        excluded_tests: doc.excluded_tests,
        test_files: None,
        q: doc.q,
        names: doc.names.clone(),
        districts: doc.districts.clone(),
        files: Vec::new(),
        nodes: Vec::new(),
        code_lines: None,
        edges: Vec::new(),
        landmarks: doc.landmarks.clone(),
        symbols: BTreeMap::new(),
        uses: BTreeMap::new(),
        roads: doc.roads.clone(),
        lang: doc.lang.clone(),
        coverage: doc.coverage.clone(),
        parcels: doc.parcels.as_ref().map(|_| BTreeMap::new()),
        footprint_centroids: None,
        file_neighbourhoods: None,
        neighbourhoods: None,
        debt: None,
    };
    MapOverview {
        document,
        file_count: doc.files.len(),
        map_sha256,
        flows: flows.into_values().collect(),
        files,
    }
}

pub(crate) fn search_index(doc: &MapDocument) -> Vec<SearchFile> {
    doc.files
        .iter()
        .zip(&doc.nodes)
        .enumerate()
        .map(|(file, (path, node))| {
            let symbols = doc
                .symbols
                .get(&file.to_string())
                .cloned()
                .unwrap_or_default();
            let references = (0..symbols.len())
                .map(|index| doc.uses.get(&format!("{file}:{index}")).map_or(0, Vec::len))
                .collect();
            SearchFile {
                path: path.clone(),
                district: node.district(),
                fanin: node.fanin(),
                symbols,
                references,
            }
        })
        .collect()
}

pub(crate) fn search(index: &[SearchFile], query: &str) -> Vec<MapSearchHit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    for (id, file) in index.iter().enumerate() {
        let path = file.path.to_lowercase();
        if path.contains(&q) {
            let base = path.rsplit('/').next().unwrap_or(&path);
            let stem = base.rsplit_once('.').map_or(base, |(stem, _)| stem);
            let rank = if path == q {
                f64::NEG_INFINITY
            } else if stem == q || base == q {
                -1000.0 - file.fanin
            } else if base.starts_with(&q) {
                -file.fanin
            } else {
                100.0 - file.fanin
            };
            matches.push((rank, id, None));
        }
        for (symbol, SymbolRow((name, _, start, end))) in file.symbols.iter().enumerate() {
            let name = name.to_lowercase();
            if name.contains(&q) {
                let tier = if name == q {
                    -2000.0
                } else if name.starts_with(&q) {
                    0.0
                } else {
                    100.0
                };
                let rank = tier
                    - file.references[symbol] as f64 * 2.0
                    - end.saturating_sub(*start) as f64 / 20.0;
                matches.push((rank, id, Some(symbol)));
            }
        }
    }
    matches.sort_unstable_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    matches
        .into_iter()
        .take(14)
        .map(|(_, file, symbol_index)| {
            let row = &index[file];
            MapSearchHit {
                file,
                path: row.path.clone(),
                district: row.district,
                symbol_index,
                symbol: symbol_index.map(|i| row.symbols[i].clone()),
            }
        })
        .collect()
}

pub(crate) fn district(
    doc: &MapDocument,
    district: usize,
    symbols: Option<DistrictSymbols>,
) -> MapDistrictDetail {
    let mut files: BTreeSet<_> = doc
        .nodes
        .iter()
        .enumerate()
        .filter_map(|(i, row)| (row.district() == district).then_some(i))
        .collect();
    let mut edges = Vec::new();
    for &[a, b] in &doc.edges {
        if doc.nodes[a].district() == district || doc.nodes[b].district() == district {
            files.extend([a, b]);
            edges.push([a, b]);
        }
    }
    if let Some(symbols) = &symbols {
        files.extend(symbols.symbols.iter().map(|row| row.0 .0));
    }
    let uses = doc
        .uses
        .iter()
        .filter_map(|(key, users)| {
            let (file, _) = key.split_once(':')?;
            let file: usize = file.parse().ok()?;
            (doc.nodes.get(file)?.district() == district).then(|| {
                files.extend(users);
                (key.clone(), users.clone())
            })
        })
        .collect();
    let files = files
        .into_iter()
        .map(|id| {
            let mut file = MapFileDetail::at(doc, id, doc.nodes[id].district() == district);
            if doc.nodes[id].district() != district {
                file.symbols.clear();
            }
            (id, file)
        })
        .collect();
    let neighbourhoods = doc
        .neighbourhoods
        .iter()
        .flatten()
        .filter(|(_, row)| row.d == district)
        .map(|(id, row)| (id.clone(), row.clone()))
        .collect();
    MapDistrictDetail {
        district,
        files,
        edges,
        uses,
        neighbourhoods,
        symbols,
    }
}

pub(crate) fn read<T: DeserializeOwned>(file: File) -> Result<T> {
    Ok(serde_json::from_reader(BufReader::new(file))?)
}

pub(crate) fn read_map(file: File) -> Result<(MapDocument, String)> {
    use std::io::Read;
    let mut bytes = Vec::new();
    file.take(crate::service::worker_result::EARLY_MAP_MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    anyhow::ensure!(
        bytes.len() as u64 <= crate::service::worker_result::EARLY_MAP_MAX_BYTES,
        "map exceeds artifact limit"
    );
    Ok((
        serde_json::from_slice(&bytes)?,
        format!("{:x}", Sha256::digest(&bytes)),
    ))
}

fn write(path: &Path, data: &impl Serialize) -> Result<()> {
    let mut out = BufWriter::new(File::create(path)?);
    serde_json::to_writer(&mut out, data)?;
    out.flush()?;
    Ok(())
}

/// Called in private staging before the retained snapshot becomes visible.
pub(crate) fn write_pieces(snapshot: &Path) -> Result<()> {
    let (doc, digest) = read_map(File::open(snapshot.join("map.json"))?)?;
    let root = snapshot.join(DIRECTORY);
    fs::create_dir(&root)?;
    write(&root.join("overview.json"), &overview(&doc, digest))?;
    write(&root.join("search.json"), &search_index(&doc))?;
    for id in doc.districts.keys() {
        let id: usize = id.parse().context("invalid district ID")?;
        let file = File::open(snapshot.join("symbols").join(format!("{id}.json")));
        let symbols = match file {
            Ok(file) => Some(read(file)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        write(
            &root.join(format!("{id}.json")),
            &district(&doc, id, symbols),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod benchmark_fixture {
    use super::*;
    use crate::{
        personal::Library,
        service::store::{PersonalSnapshot, Repository},
    };

    #[derive(Deserialize)]
    struct Input {
        name: String,
        commit: String,
        files: usize,
        tests: usize,
    }

    // The benchmark prepares exactly the approved public pins in a disposable
    // runner. Use the real snapshot store and writer without exposing a CLI
    // path for importing prebuilt third-party maps into personal libraries.
    #[test]
    #[ignore = "runner-only private fixture"]
    fn install() -> Result<()> {
        let root = std::env::var("TOLMAP_QUERY_BENCHMARK_ROOT")?;
        let root = Path::new(&root);
        let input: Vec<Input> = read(File::open(root.join("inputs.json"))?)?;
        let library = Library::open(Some(&root.join("data")))?;
        let mut cases = Vec::new();
        for case in input {
            let input = root.join("maps").join(&case.name);
            let repository = uuid::Uuid::new_v4().to_string();
            let snapshot = uuid::Uuid::new_v4().to_string();
            let destination = root
                .join("data/repositories")
                .join(&repository)
                .join("snapshots")
                .join(&snapshot);
            let map_path = destination.join("map.json");
            let (doc, _) = read_map(File::open(input.join("map.json"))?)?;
            let tests = doc.test_files.context("map lacks test labels")?;
            anyhow::ensure!(
                doc.files.len() == case.files && tests.len() == case.tests,
                "curated pin counts changed"
            );
            let test = tests
                .into_iter()
                .find(|i| {
                    !doc.landmarks
                        .iter()
                        .any(|LandmarkRow((landmark, ..))| landmark == i)
                        && doc.code_lines.as_ref().is_some_and(|rows| rows[*i] > 0)
                        && doc.districts[&doc.nodes[*i].district().to_string()].class
                            == DistrictClass::Mainland
                })
                .context("no actionable test path in a mainland district")?;
            let mut districts: BTreeMap<_, Vec<&str>> = BTreeMap::new();
            for LandmarkRow((i, ..)) in &doc.landmarks {
                districts
                    .entry(doc.nodes[*i].district())
                    .or_default()
                    .push(&doc.files[*i]);
            }
            let names: BTreeMap<_, _> = districts
                .keys()
                .map(|id| (*id, &doc.names[&id.to_string()]))
                .collect();
            crate::personal::private(destination.parent().context("snapshot parent missing")?)?;
            fs::rename(input, &destination)?;
            write_pieces(&destination)?;
            library.store.register(&Repository {
                id: repository.clone(),
                name: case.name.clone(),
                kind: "local".into(),
                location: root.join("offline-checkout").display().to_string(),
                observed_head: None,
                observed_at: None,
            })?;
            library.store.personal_begin(&repository, &snapshot)?;
            library.store.personal_finish(
                &snapshot,
                Ok(&PersonalSnapshot {
                    id: snapshot.clone(),
                    repository,
                    commit: case.commit,
                    map_path,
                    source_path: root.join("offline-source.git"),
                    indexed_at: String::new(),
                }),
            )?;
            cases.push(serde_json::json!({
                "name": case.name, "snapshot": snapshot, "path": doc.files[test], "file": test,
                "district": doc.nodes[test].district(), "districts": names, "landmarks": districts,
                "mappedFiles": case.files, "mappedTests": case.tests,
            }));
        }
        write(&root.join("cases.json"), &cases)
    }
}

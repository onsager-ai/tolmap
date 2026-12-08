//! Renderable pieces of a saved map. File and symbol IDs are snapshot-wide.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{BufReader, BufWriter, Write},
    path::Path,
    time::SystemTime,
};

use anyhow::{Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

mod folders;

use crate::schema::{
    CoverageReport, District, DistrictClass, DistrictSymbols, LandmarkRow, MapDocument,
    Neighbourhood, NodeRow, RoadRow, SymbolRow,
};

pub(crate) const DIRECTORY: &str = "query-v2";

pub(crate) enum MapPieceQuery {
    Overview,
    Search { q: String },
    District { district: usize },
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MapOverview {
    pub repo: String,
    pub lang: String,
    pub q: f64,
    pub coverage: Option<CoverageReport>,
    pub excluded_tests: Option<usize>,
    pub names: BTreeMap<String, String>,
    pub districts: BTreeMap<String, District>,
    pub landmarks: Vec<LandmarkRow>,
    pub roads: Vec<RoadRow>,
    pub flows: Vec<DistrictFlow>,
    pub file_count: usize,
    pub map_sha256: String,
    pub has_parcels: bool,
    pub files: BTreeMap<usize, MapFileDetail>,
    pub summaries: BTreeMap<usize, DistrictSummary>,
}

#[derive(Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DistrictSummary {
    pub most_imported: Option<usize>,
    pub mostly: Option<String>,
    pub bridge_target: Option<usize>,
    pub folder_count: Option<usize>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct StoredOverview {
    pub overview: MapOverview,
    pub map_bytes: u64,
    pub modified: SystemTime,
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

impl MapDistrictDetail {
    pub(crate) fn fits(&self, overview: &MapOverview) -> bool {
        self.files.iter().all(|(&id, row)| {
            id < overview.file_count
                && overview
                    .districts
                    .contains_key(&row.node.district().to_string())
        }) && self
            .edges
            .iter()
            .flatten()
            .all(|id| self.files.contains_key(id))
            && self.symbols.as_ref().is_none_or(|symbols| {
                symbols.district == self.district
                    && symbols.symbol_indices.len() == symbols.symbols.len()
                    && symbols
                        .symbols
                        .iter()
                        .all(|row| self.files.contains_key(&row.0 .0))
            })
    }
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
    let bridges: BTreeMap<_, _> = doc
        .landmarks
        .iter()
        .filter(|LandmarkRow((_, kind, ..))| kind == "bridge")
        .map(|LandmarkRow((file, ..))| (*file, doc.nodes[*file].district()))
        .collect();
    let mut bridge_counts = BTreeMap::<usize, BTreeMap<usize, usize>>::new();
    for &[from_file, to_file] in &doc.edges {
        let from = doc.nodes[from_file].district();
        let to = doc.nodes[to_file].district();
        if from != to {
            for (file, other) in [(from_file, to), (to_file, from)] {
                if bridges.contains_key(&file) {
                    *bridge_counts
                        .entry(file)
                        .or_default()
                        .entry(other)
                        .or_default() += 1;
                }
            }
        }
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
    let mut members = BTreeMap::<usize, Vec<usize>>::new();
    for (file, node) in doc.nodes.iter().enumerate() {
        members.entry(node.district()).or_default().push(file);
    }
    let mut summaries = BTreeMap::new();
    let mut references = BTreeSet::new();
    for (id, files) in members {
        let landmarks: Vec<_> = doc
            .landmarks
            .iter()
            .filter(|LandmarkRow((file, ..))| doc.nodes[*file].district() == id)
            .collect();
        let most_imported = landmarks
            .iter()
            .find_map(|LandmarkRow((file, kind, ..))| (kind == "hub").then_some(*file))
            .or_else(|| {
                files.iter().copied().max_by(|&a, &b| {
                    let artifact = |id: usize| {
                        matches!(
                            doc.files[id].rsplit('/').next(),
                            Some("__init__.py" | "exceptions.py" | "errors.py")
                        )
                    };
                    artifact(b)
                        .cmp(&artifact(a))
                        .then_with(|| doc.nodes[a].fanin().total_cmp(&doc.nodes[b].fanin()))
                        .then_with(|| b.cmp(&a))
                })
            });
        let bridge_target = landmarks
            .iter()
            .find_map(|LandmarkRow((file, kind, ..))| (kind == "bridge").then_some(file))
            .and_then(|file| bridge_counts.get(file))
            .and_then(|counts| {
                counts
                    .iter()
                    .max_by_key(|(target, count)| (*count, std::cmp::Reverse(*target)))
            })
            .map(|(target, _)| *target);
        let (mostly, folder_count) = folders::summary(files.iter().map(|&i| doc.files[i].as_str()));
        references.extend(most_imported);
        references.extend(landmarks.iter().map(|LandmarkRow((file, ..))| *file));
        summaries.insert(
            id,
            DistrictSummary {
                most_imported,
                mostly,
                bridge_target,
                folder_count: Some(folder_count),
            },
        );
    }
    // All hubs participate in name disambiguation and the common ring scale.
    references.extend(
        doc.nodes
            .iter()
            .enumerate()
            .filter_map(|(file, node)| (node.fanin() >= 30.0).then_some(file)),
    );
    let files = references
        .into_iter()
        .map(|id| {
            let mut file = MapFileDetail::at(doc, id, false);
            file.symbols.clear();
            (id, file)
        })
        .collect();
    MapOverview {
        repo: doc.repo.clone(),
        lang: doc.lang.clone(),
        q: doc.q,
        coverage: doc.coverage.clone(),
        excluded_tests: doc.excluded_tests,
        names: doc.names.clone(),
        districts: doc.districts.clone(),
        landmarks: doc.landmarks.clone(),
        roads: doc.roads.clone(),
        flows: flows.into_values().collect(),
        file_count: doc.files.len(),
        map_sha256,
        has_parcels: doc.parcels.is_some(),
        files,
        summaries,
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

pub(crate) struct SearchIndex {
    files: Vec<SearchFile>,
    paths: Vec<String>,
    names: Vec<Vec<String>>,
    exact: BTreeMap<String, usize>,
}

impl SearchIndex {
    pub(crate) fn new(files: Vec<SearchFile>) -> Result<Self> {
        anyhow::ensure!(
            files
                .iter()
                .all(|file| file.symbols.len() == file.references.len()),
            "invalid search symbol references"
        );
        let paths: Vec<_> = files.iter().map(|file| file.path.to_lowercase()).collect();
        let names = files
            .iter()
            .map(|file| {
                file.symbols
                    .iter()
                    .map(|SymbolRow((name, ..))| name.to_lowercase())
                    .collect()
            })
            .collect();
        let exact: BTreeMap<_, _> = files
            .iter()
            .enumerate()
            .map(|(i, file)| (file.path.clone(), i))
            .collect();
        anyhow::ensure!(exact.len() == files.len(), "duplicate search path");
        Ok(Self {
            files,
            paths,
            names,
            exact,
        })
    }

    pub(crate) fn search(&self, q: &str) -> Vec<MapSearchHit> {
        let hit = |file: usize, symbol_index: Option<usize>| {
            let row = &self.files[file];
            MapSearchHit {
                file,
                path: row.path.clone(),
                district: row.district,
                symbol_index,
                symbol: symbol_index.map(|i| row.symbols[i].clone()),
            }
        };
        // Reserve the first slot for a case-sensitive path match. Rank the
        // remaining file and symbol hits together as for any other query.
        let exact = self.exact.get(q).copied();
        let limit = 14 - usize::from(exact.is_some());
        let folded = q.to_lowercase();
        let q = folded.as_str();
        let mut best = Vec::with_capacity(limit);
        let mut offer = |rank: f64, file: usize, symbol: Option<usize>| {
            let i = best.partition_point(|&(r, id, s): &(f64, usize, Option<usize>)| {
                r.total_cmp(&rank)
                    .then_with(|| id.cmp(&file))
                    .then_with(|| s.cmp(&symbol))
                    .is_lt()
            });
            if i < limit {
                if best.len() == limit {
                    best.pop();
                }
                best.insert(i, (rank, file, symbol));
            }
        };
        for (id, file) in self.files.iter().enumerate() {
            let path = &self.paths[id];
            if exact != Some(id) && path.contains(q) {
                let base = path.rsplit('/').next().unwrap_or(path);
                let stem = base.rsplit_once('.').map_or(base, |(stem, _)| stem);
                let tier = if stem == q || base == q {
                    -1000.0
                } else if base.starts_with(q) {
                    0.0
                } else {
                    100.0
                };
                offer(tier - file.fanin, id, None);
            }
            for (symbol, name) in self.names[id].iter().enumerate() {
                if name.contains(q) {
                    let SymbolRow((_, _, start, end)) = &file.symbols[symbol];
                    let tier = if name == q {
                        -2000.0
                    } else if name.starts_with(q) {
                        0.0
                    } else {
                        100.0
                    };
                    let rank = tier
                        - file.references[symbol] as f64 * 2.0
                        - end.saturating_sub(*start) as f64 / 20.0;
                    offer(rank, id, Some(symbol));
                }
            }
        }
        exact
            .into_iter()
            .map(|file| hit(file, None))
            .chain(best.into_iter().map(|(_, file, symbol)| hit(file, symbol)))
            .collect()
    }
}

pub(crate) fn district(
    doc: &MapDocument,
    district: usize,
    symbols: Option<&DistrictSymbols>,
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
        files.extend(
            symbols
                .symbols
                .iter()
                .map(|row| row.0 .0)
                .filter(|&file| file < doc.files.len()),
        );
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
        symbols: None,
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
    let doc: MapDocument = serde_json::from_slice(&bytes)?;
    let n = doc.files.len();
    anyhow::ensure!(
        doc.nodes.len() == n
            && doc
                .nodes
                .iter()
                .all(|row| doc.districts.contains_key(&row.district().to_string()))
            && doc.edges.iter().flatten().all(|&i| i < n)
            && doc.landmarks.iter().all(|LandmarkRow((i, ..))| *i < n)
            && doc.uses.values().flatten().all(|&i| i < n)
            && doc.code_lines.as_ref().is_none_or(|rows| rows.len() == n)
            && doc
                .footprint_centroids
                .as_ref()
                .is_none_or(|rows| rows.len() == n)
            && doc
                .file_neighbourhoods
                .as_ref()
                .is_none_or(|rows| rows.len() == n),
        "invalid saved map indices"
    );
    Ok((doc, format!("{:x}", Sha256::digest(&bytes))))
}

fn write(path: &Path, data: &impl Serialize) -> Result<()> {
    let mut out = BufWriter::new(File::create(path)?);
    serde_json::to_writer(&mut out, data)?;
    out.flush()?;
    Ok(())
}

/// Called in private staging before the retained snapshot becomes visible.
pub(crate) fn write_pieces(snapshot: &Path) -> Result<()> {
    let map = File::open(snapshot.join("map.json"))?;
    let metadata = map.metadata()?;
    let (doc, digest) = read_map(map)?;
    let root = snapshot.join(DIRECTORY);
    fs::create_dir(&root)?;
    write(
        &root.join("overview.json"),
        &StoredOverview {
            overview: overview(&doc, digest),
            map_bytes: metadata.len(),
            modified: metadata.modified()?,
        },
    )?;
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
            &district(&doc, id, symbols.as_ref()),
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn exact_search_path_preserves_ranked_matches() {
    let exact = "src/Map.rs";
    let make_file = |path: String, fanin: f64| SearchFile {
        path,
        district: 0,
        fanin,
        symbols: Vec::new(),
        references: Vec::new(),
    };
    let mut files = vec![
        make_file("src/map.rs".into(), 500.0),
        make_file(exact.into(), 0.0),
    ];
    files[1].symbols.push(SymbolRow((exact.into(), 0, 1, 2)));
    files[1].references.push(0);
    files.extend((0..14).map(|i| make_file(format!("copy{i}/src/Map.rs"), f64::from(i))));
    let index = SearchIndex::new(files).unwrap();

    let hits = index.search(exact);
    assert_eq!(
        hits.len(),
        14,
        "an exact path must still return related hits"
    );
    let identities: Vec<_> = hits
        .iter()
        .map(|hit| (hit.file, hit.symbol_index))
        .collect();
    let expected: Vec<_> = [(1, None), (1, Some(0)), (0, None)]
        .into_iter()
        .chain((5..16).rev().map(|file| (file, None)))
        .collect();
    assert_eq!(identities, expected);
    assert_eq!(index.search("src/map.rs")[0].file, 0);
    assert_eq!(index.search("SRC/MAP.RS")[0].symbol_index, Some(0));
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
                location: root
                    .join("offline-checkouts")
                    .join(&case.name)
                    .display()
                    .to_string(),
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

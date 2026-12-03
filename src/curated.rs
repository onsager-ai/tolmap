//! Offline mapper handoff. Each frame carries a bounded part of the map or
//! one district's symbols. The host never opens sandbox-created paths.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Write};
use std::path::Path;

use anyhow::{Context, Result};
use serde::Serialize;
use tolmap::extract::LanguageKind;
use tolmap::progress::Progress;
use tolmap::schema::{DistrictSymbols, MapDocument};

const MAGIC: &[u8] = b"TOLMAP3\n";
const BUNDLE_VERSION: u32 = 3;
const PART_BYTES: usize = 1024 * 1024;
const END: u32 = u32::MAX;

#[derive(Serialize)]
struct Overview<'a> {
    bundle_version: u32,
    symbol_edge_kinds: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    test_files: Option<&'a [usize]>,
    #[serde(flatten)]
    map: &'a MapDocument,
}

#[derive(Serialize)]
struct DistrictPart {
    bundle_version: u32,
    incoming: BTreeMap<usize, BTreeSet<usize>>,
    #[serde(flatten)]
    symbols: DistrictSymbols,
}

pub fn build_and_export(
    source: &Path,
    languages: &[LanguageKind],
    out: &Path,
    include_tests: bool,
) -> Result<()> {
    let progress = Progress::silent();
    #[cfg(target_os = "linux")]
    let progress = if std::env::var_os("TOLMAP_MEASURE_CURATED").is_some() {
        Progress::new(measurement_event)
    } else {
        progress
    };
    let (mut map, symbols, test_files) = tolmap::geometry::build_curated_with_progress(
        source,
        languages,
        out,
        include_tests,
        &progress,
    )?;
    progress.log("curated_export_start");
    // The curated renderer uses the hierarchical district documents.
    // Legacy rooms and their references would duplicate symbols at startup.
    map.symbols.clear();
    map.uses.clear();
    let mut stream = io::BufWriter::new(io::stdout().lock());
    progress.log("curated_overview_start");
    stream.write_all(MAGIC)?;
    write_document(
        &mut stream,
        0,
        &Overview {
            bundle_version: BUNDLE_VERSION,
            symbol_edge_kinds: &symbols.kinds,
            test_files: include_tests.then_some(test_files.as_slice()),
            map: &map,
        },
    )?;
    progress.log("curated_overview_end");
    progress.log("curated_index_start");
    let mut incoming = BTreeMap::<usize, BTreeMap<usize, BTreeSet<usize>>>::new();
    for &[source, target, ..] in &symbols.edges {
        let from = map.nodes[symbols.symbols[source].0 .0].district();
        let to = map.nodes[symbols.symbols[target].0 .0].district();
        if from != to {
            incoming
                .entry(to)
                .or_default()
                .entry(target)
                .or_default()
                .insert(from);
        }
    }
    progress.log("curated_index_end");
    progress.log("curated_districts_start");
    let mut districts = map
        .districts
        .keys()
        .map(|id| id.parse::<u32>())
        .collect::<std::result::Result<Vec<_>, _>>()?;
    districts.sort_unstable();
    for id in districts {
        let component = id
            .checked_add(1)
            .filter(|&component| component != END)
            .context("district ID does not fit export")?;
        let doc = symbols
            .source_owned_district(&map, id as usize)
            .context("missing district symbols")?;
        write_document(
            &mut stream,
            component,
            &DistrictPart {
                bundle_version: BUNDLE_VERSION,
                incoming: incoming.remove(&(id as usize)).unwrap_or_default(),
                symbols: doc,
            },
        )?;
    }
    write_frame(&mut stream, END, &[])?;
    stream.flush()?;
    progress.log("curated_districts_end");
    progress.log("curated_export_end");
    Ok(())
}

#[cfg(target_os = "linux")]
fn measurement_event(event: tolmap::worker::WorkerEvent) {
    use tolmap::worker::WorkerEvent;

    let (stage, boundary) = match event {
        WorkerEvent::StageStarted { stage, .. } => (format!("{stage:?}"), "start"),
        WorkerEvent::StageFinished { stage, success, .. } => {
            (format!("{stage:?}"), if success { "end" } else { "failed" })
        }
        WorkerEvent::Log { message, .. } => {
            let (stage, boundary) = match message.as_ref() {
                "curated_extract_start" => ("Extraction", "start"),
                "curated_extract_end" => ("Extraction", "end"),
                "curated_prepare_start" => ("PrepareMap", "start"),
                "curated_prepare_end" => ("PrepareMap", "end"),
                "curated_symbols_start" => ("MappedSymbols", "start"),
                "curated_symbols_end" => ("MappedSymbols", "end"),
                "curated_export_start" => ("Export", "start"),
                "curated_export_end" => ("Export", "end"),
                "curated_overview_start" => ("OverviewSerialization", "start"),
                "curated_overview_end" => ("OverviewSerialization", "end"),
                "curated_index_start" => ("IncomingIndex", "start"),
                "curated_index_end" => ("IncomingIndex", "end"),
                "curated_districts_start" => ("DistrictExport", "start"),
                "curated_districts_end" => ("DistrictExport", "end"),
                // The pipeline emits merge_tiny immediately before district layout.
                message if message.starts_with("merge_tiny ") => ("DistrictLayout", "start"),
                message
                    if message.starts_with("index_timing ")
                        && message.contains("\"stage\":\"district_layout\"") =>
                {
                    ("DistrictLayout", "end")
                }
                _ => return,
            };
            (stage.to_owned(), boundary)
        }
        _ => return,
    };
    let mut clock = std::mem::MaybeUninit::<libc::timespec>::uninit();
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // Both calls initialize their output structs on success.
    let (clock, usage) = unsafe {
        if libc::clock_gettime(libc::CLOCK_MONOTONIC, clock.as_mut_ptr()) != 0
            || libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) != 0
        {
            return;
        }
        (clock.assume_init(), usage.assume_init())
    };
    let mono_ns = clock.tv_sec * 1_000_000_000 + clock.tv_nsec;
    let cpu_us = |time: libc::timeval| time.tv_sec * 1_000_000 + time.tv_usec;
    let scratch_used = rustix::fs::statvfs("/tmp")
        .map(|stats| ((stats.f_blocks - stats.f_bfree) * stats.f_frsize).to_string())
        .unwrap_or_else(|_| "unavailable".to_owned());
    eprintln!(
        "TOLMAP_MEASUREMENT stage={stage} boundary={boundary} mono_ns={mono_ns} cpu_us={} peak_rss_kib={} scratch_used={scratch_used}",
        cpu_us(usage.ru_utime) + cpu_us(usage.ru_stime),
        usage.ru_maxrss,
    );
}

fn write_frame(stream: &mut impl Write, component: u32, data: &[u8]) -> io::Result<()> {
    stream.write_all(&component.to_be_bytes())?;
    stream.write_all(&(data.len() as u32).to_be_bytes())?;
    stream.write_all(data)
}

fn write_document(stream: &mut impl Write, component: u32, doc: &impl Serialize) -> Result<()> {
    let mut writer = PartWriter {
        stream,
        component,
        pending: Vec::with_capacity(PART_BYTES),
    };
    serde_json::to_writer(&mut writer, doc)?;
    writer.flush()?;
    Ok(())
}

struct PartWriter<'a, W> {
    stream: &'a mut W,
    component: u32,
    pending: Vec<u8>,
}

impl<W: Write> Write for PartWriter<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let n = bytes.len().min(PART_BYTES - self.pending.len());
        self.pending.extend_from_slice(&bytes[..n]);
        if self.pending.len() == PART_BYTES {
            self.flush()?;
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        if !self.pending.is_empty() {
            write_frame(self.stream, self.component, &self.pending)?;
            self.pending.clear();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_boundary_has_no_empty_part_and_next_byte_splits() {
        for excess in [0, 1] {
            let mut stream = Vec::new();
            write_document(&mut stream, 7, &"x".repeat(PART_BYTES - 2 + excess)).unwrap();
            assert_eq!(&stream[..4], &7u32.to_be_bytes());
            assert_eq!(&stream[4..8], &(PART_BYTES as u32).to_be_bytes());
            if excess == 0 {
                assert_eq!(stream.len(), PART_BYTES + 8);
            } else {
                assert_eq!(&stream[PART_BYTES + 8..], &[0, 0, 0, 7, 0, 0, 0, 1, b'"']);
            }
        }
    }
}

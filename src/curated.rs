//! Artifact handoff for the Linux offline mapper. The host never sees the
//! sandbox filesystem. Stdout carries only the map and its district symbols.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use rustix::fs::{open, openat, Dir, Mode, OFlags};
use serde::{de::IgnoredAny, Deserialize};
use tolmap::extract::LanguageKind;

const MAX_PAGE: u64 = 20 * 1024 * 1024;
const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

#[derive(Deserialize)]
struct DistrictKeys {
    districts: BTreeMap<String, IgnoredAny>,
}

pub fn build_and_export(source: &Path, languages: &[LanguageKind], out: &Path) -> Result<()> {
    let root = open(out, READ_FLAGS | OFlags::DIRECTORY, Mode::empty())?;
    tolmap::geometry::build_curated(source, languages, out)?;

    let mut remaining = MAX_PAGE;
    let map = read_regular(&root, "map.json", &mut remaining)?;
    let DistrictKeys { districts } = serde_json::from_slice(&map)?;
    let expected = districts
        .keys()
        .map(|id| {
            let number = id.parse::<usize>().context("invalid map district ID")?;
            ensure!(number.to_string() == *id, "invalid map district ID");
            Ok(format!("{id}.json"))
        })
        .collect::<Result<BTreeSet<_>>>()?;
    let symbols = openat(
        &root,
        "map.symbols",
        READ_FLAGS | OFlags::DIRECTORY,
        Mode::empty(),
    )?;
    let mut count = 0;
    for entry in Dir::read_from(&symbols)? {
        let entry = entry?;
        let name = entry.file_name().to_str()?;
        if name == "." || name == ".." {
            continue;
        }
        ensure!(expected.contains(name), "unexpected district symbol file");
        count += 1;
    }
    ensure!(count == expected.len(), "missing district symbols");

    let mut stream = io::stdout().lock();
    stream.write_all(b"{\"map\":")?;
    stream.write_all(&map)?;
    stream.write_all(b",\"symbols\":{")?;
    for (index, id) in districts.keys().enumerate() {
        let data = read_regular(&symbols, &format!("{id}.json"), &mut remaining)?;
        if index > 0 {
            stream.write_all(b",")?;
        }
        write!(stream, "\"{id}\":")?;
        stream.write_all(&data)?;
    }
    stream.write_all(b"}}")?;
    stream.flush()?;
    Ok(())
}

fn read_regular(directory: impl AsFd, name: &str, remaining: &mut u64) -> Result<Vec<u8>> {
    // Open relative to the pinned directory and check the descriptor itself.
    // O_NONBLOCK keeps an unexpected FIFO from waiting for a peer at open.
    let file = File::from(openat(directory, name, READ_FLAGS, Mode::empty())?);
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "{name} is not a regular file");
    ensure!(
        metadata.len() <= *remaining,
        "map and symbols exceed page size limit"
    );
    let mut bytes = Vec::new();
    file.take(*remaining + 1).read_to_end(&mut bytes)?;
    let size = bytes.len() as u64;
    ensure!(size <= *remaining, "map and symbols exceed page size limit");
    *remaining -= size;
    Ok(bytes)
}

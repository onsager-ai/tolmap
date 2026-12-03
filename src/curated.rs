//! Offline mapper handoff. Each frame carries a bounded part of the map or
//! one district's symbols. The host never opens sandbox-created paths.

use std::io::{self, Write};
use std::path::Path;

use anyhow::{Context, Result};
use serde::Serialize;
use tolmap::extract::LanguageKind;

const MAGIC: &[u8] = b"TOLMAP1\n";
const PART_BYTES: usize = 1024 * 1024;
const END: u32 = u32::MAX;

pub fn build_and_export(source: &Path, languages: &[LanguageKind], out: &Path) -> Result<()> {
    let (mut map, symbols) = tolmap::geometry::build_curated(source, languages, out)?;
    // The curated renderer uses the hierarchical district documents.
    // Legacy rooms and their references would duplicate symbols at startup.
    map.symbols.clear();
    map.uses.clear();
    let mut stream = io::BufWriter::new(io::stdout().lock());
    stream.write_all(MAGIC)?;
    write_document(&mut stream, 0, &map)?;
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
            .district(&map, id as usize)
            .context("missing district symbols")?;
        write_document(&mut stream, component, &doc)?;
    }
    write_frame(&mut stream, END, &[])?;
    stream.flush()?;
    Ok(())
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

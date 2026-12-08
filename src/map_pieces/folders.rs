//! The same ranked folder breakdown used by web/src/map/packageLayout.ts.
//! Keep the collapsed inspector counts and dominant folder available before detail loads.
use std::{cmp::Reverse, collections::BTreeMap};

const LIMIT: usize = 5;

struct Row<'a> {
    path: String,
    depth: usize,
    files: Vec<&'a [&'a str]>,
}

impl<'a> Row<'a> {
    fn new(files: Vec<&'a [&'a str]>) -> Self {
        let first = files[0];
        let depth = first
            .iter()
            .enumerate()
            .take_while(|&(i, part)| files.iter().all(|path| path.get(i) == Some(part)))
            .count();
        let path = if depth == 0 {
            ".".into()
        } else {
            first[..depth].join("/")
        };
        Self { path, depth, files }
    }

    fn split(&self) -> (Vec<Self>, usize) {
        let mut branches = BTreeMap::<_, Vec<_>>::new();
        let mut direct = 0;
        for file in &self.files {
            if let Some(branch) = file.get(self.depth) {
                branches.entry(branch).or_default().push(*file);
            } else {
                direct += 1;
            }
        }
        (branches.into_values().map(Self::new).collect(), direct)
    }
}

fn rank(rows: &mut [Row<'_>]) {
    rows.sort_by(|a, b| (Reverse(a.files.len()), &a.path).cmp(&(Reverse(b.files.len()), &b.path)));
}

pub(super) fn summary<'a>(files: impl Iterator<Item = &'a str>) -> (Option<String>, usize) {
    let paths: Vec<Vec<_>> = files
        .map(|file| {
            file.rsplit_once('/')
                .map_or_else(Vec::new, |(path, _)| path.split('/').collect())
        })
        .collect();
    if paths.is_empty() {
        return (None, 0);
    }
    let root = Row::new(paths.iter().map(Vec::as_slice).collect());
    let total = root.files.len();
    let (mut rows, mut other) = root.split();
    rank(&mut rows);
    other += rows
        .drain(LIMIT.min(rows.len())..)
        .map(|row| row.files.len())
        .sum::<usize>();
    if other > rows.first().map_or(0, |row| row.files.len()) {
        rows = vec![root];
        other = 0;
    }
    loop {
        let mut split = None;
        for (i, row) in rows.iter().enumerate() {
            if (row.files.len() as f64) / (total as f64) < 0.15 {
                break;
            }
            let (children, direct) = row.split();
            if children.len() <= 1 {
                continue;
            }
            let mut combined: Vec<_> = rows
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, row)| (row, false))
                .chain(children.iter().map(|row| (row, true)))
                .collect();
            combined.sort_by(|(a, _), (b, _)| {
                (Reverse(a.files.len()), &a.path).cmp(&(Reverse(b.files.len()), &b.path))
            });
            let covered = combined
                .iter()
                .take(LIMIT)
                .filter(|(_, child)| *child)
                .map(|(row, _)| row.files.len())
                .sum::<usize>();
            let next_other = other
                + direct
                + combined
                    .iter()
                    .skip(LIMIT)
                    .map(|(row, _)| row.files.len())
                    .sum::<usize>();
            if (covered as f64) / (row.files.len() as f64) >= 0.8
                && next_other <= combined[0].0.files.len()
            {
                split = Some((i, children, next_other));
                break;
            }
        }
        let Some((i, children, next_other)) = split else {
            break;
        };
        rows.remove(i);
        rows.extend(children);
        rank(&mut rows);
        rows.truncate(LIMIT);
        other = next_other;
    }
    let count = rows.len();
    let mostly = rows.into_iter().next().and_then(|first| {
        ((1000.0 * first.files.len() as f64 / total as f64).round() >= 400.0).then_some(first.path)
    });
    (mostly, count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_the_common_parent_when_a_split_would_hide_most_files() {
        let paths = [
            "src/a/f", "src/b/f", "src/c/f", "src/d/f", "src/e/f", "src/g/f", "src/h/f", "src/i/f",
            "src/j/f", "src/k/f", "src/l/f",
        ];
        assert_eq!(summary(paths.into_iter()), (Some("src".into()), 1));
    }

    #[test]
    fn uses_the_dominant_branch_and_omits_even_coverage() {
        assert_eq!(
            summary(["src/a/f", "src/a/g", "src/b/f"].into_iter()),
            (Some("src/a".into()), 2)
        );
        assert_eq!(
            summary(["src/a/f", "src/b/f", "src/c/f"].into_iter()),
            (None, 3)
        );
    }
}

//! The SQLite store. Cache key is `(slug, commit_sha)` -- docs/ARCHITECTURE.md's
//! "the repository holds intent, the store holds derivation" -- and this is
//! also what makes finding 4's warm start possible outside an eval script:
//! `warm_start_source` is how a job finds the previous commit's membership
//! to seed the partitioner with.
//!
//! **The map document itself is stored as a content-addressed file next to
//! the database, not a BLOB column.** Two reasons: `geometry::build_from_graph_warm`
//! already writes it to disk as part of running the pipeline (this is how
//! the reference CLI works too, and reproducing that write path rather than
//! also serialising into SQLite avoids doing the ~megabyte JSON encode
//! twice); and serving `GET /api/maps/{owner}/{repo}` can then stream the
//! file straight back without going through the database or an extra
//! deserialise/reserialise round trip. The database row is the index into
//! that file, not a duplicate of its content -- `map_path` is the join key.
//! Each complete snapshot is published atomically in the immutable directory
//! `<cache_dir>/maps/<owner>/<repo>/<commit>-<job_id>-<publication_id>/<commit>.json`.
//! The row's `map_path` is load-bearing: readers follow the registered snapshot
//! instead of reconstructing a path, so fewer places have to agree on the
//! layout convention.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result};
use rusqlite::{params, Connection};

use crate::naming::{CacheEntry, NameCache};
use crate::schema::MapDocument;
use crate::service::eta::TimingRow;

#[derive(Clone, Debug)]
pub struct MapRow {
    pub slug: String,
    pub owner: String,
    pub repo: String,
    pub commit: String,
    pub branch: Option<String>,
    pub lang: String,
    pub files: i64,
    pub districts: i64,
    pub modularity: f64,
    pub map_path: PathBuf,
    pub indexed_at: String,
}

// Schema lives in one place (here) and migrates forward via `user_version`,
// per CLAUDE.md's "migrate forward" convention -- there is one migration
// today, but the mechanism is the point: a second one appends to this slice
// rather than editing the first.
const PERSONAL_LIBRARY_SCHEMA_VERSION: i64 = 8;
const MIGRATIONS: &[&str] = &[
    r#"
    CREATE TABLE maps (
        slug        TEXT NOT NULL,
        owner       TEXT NOT NULL,
        repo        TEXT NOT NULL,
        commit_sha  TEXT NOT NULL,
        branch      TEXT,
        lang        TEXT NOT NULL,
        files       INTEGER NOT NULL,
        districts   INTEGER NOT NULL,
        modularity  REAL NOT NULL,
        map_path    TEXT NOT NULL,
        indexed_at  TEXT NOT NULL,
        PRIMARY KEY (slug, commit_sha)
    );
    CREATE INDEX maps_slug_indexed_at ON maps(slug, indexed_at DESC);
"#,
    r#"
    CREATE TABLE district_names (
        slug TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        PRIMARY KEY (slug, fingerprint)
    );
"#,
    r#"
    CREATE TABLE job_timings (
        job_id TEXT PRIMARY KEY,
        features_json TEXT NOT NULL,
        stage_s_json TEXT NOT NULL,
        elapsed_s REAL NOT NULL,
        completed_at TEXT NOT NULL
    );
    CREATE INDEX job_timings_completed ON job_timings(completed_at DESC);
"#,
    // #97 phase 0: the job child's own peak RSS (`jobs::wait_with_peak`),
    // next to its stage durations, so `MemoryModel` can fit from the same
    // rows `EtaModel` does. Nullable: a row from before this migration, and
    // a row from a platform `wait4` does not cover, both read back `None`
    // (CLAUDE.md "migrate forward" -- never edit `job_timings`' first
    // migration above).
    "ALTER TABLE job_timings ADD COLUMN peak_rss_bytes INTEGER;",
    // #97 phase 2 (the executor contract, §6): durable jobs and leases,
    // written only in worker modes (`TOLMAP_WORKERS=loopback:N`); local
    // mode never reads or writes this table. One row per job:
    // - `status` is the master's internal state, not the public
    //   `JobSnapshot.status`: `queued`, `leased`, `running`, `done`,
    //   `failed`. A row never leaves `done` or `failed`: every update below
    //   is guarded on it, which is what keeps a cancel terminal whatever
    //   races it.
    // - `attempt` starts at 1 and counts lost workers (§10.6); a re-queue
    //   for a master restart or a graceful stop leaves it alone.
    // - `epoch` is the epoch of the job's current (or pending) assignment,
    //   0 before the first. It is raised and written when a runner starts
    //   looking for an agent, *before* the `assign` carrying it is sent, so
    //   no epoch number is ever given out twice, even across a crash
    //   between the two.
    // - `queue_order` is the admission sequence. Queues are kept in this
    //   order, and a re-queued job keeps its number, which puts it at the
    //   head of its class queue: every job still queued was admitted after
    //   it started.
    // - `spec_json` is the job's `JobSpec`, which is all a restarted master
    //   needs to rebuild the job; `snapshot_json` the last persisted
    //   `JobSnapshot`, which `GET /api/jobs/{id}` serves after a restart.
    r#"
    CREATE TABLE jobs (
        job_id            TEXT PRIMARY KEY,
        slug              TEXT NOT NULL,
        commit_sha        TEXT NOT NULL,
        spec_json         TEXT NOT NULL,
        class             INTEGER NOT NULL,
        status            TEXT NOT NULL,
        attempt           INTEGER NOT NULL,
        epoch             INTEGER NOT NULL,
        lease_holder      TEXT,
        lease_deadline_ms INTEGER,
        queue_order       INTEGER NOT NULL,
        snapshot_json     TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
    );
    CREATE INDEX jobs_status_order ON jobs(status, queue_order);
"#,
    // #97 phase 2, step 4 (the executor contract step 1): the slug a
    // timing row belongs to, so the memory model can predict a job from its
    // own repository's last measurement. Nullable: rows from before this
    // migration have none and only feed the population curve.
    "ALTER TABLE job_timings ADD COLUMN slug TEXT;",
    // #97 phase 2, step 4 (§10.6: the retry bound is per class): lost
    // workers counted on the job's current class. `attempt` keeps counting
    // every lost worker over the job's life; this one starts again at 0
    // whenever the job moves to another class (`rebind_job`), and it is
    // what the retry bound is checked against.
    "ALTER TABLE jobs ADD COLUMN class_lost INTEGER NOT NULL DEFAULT 0;",
    r#"
    -- Version 8 introduces the personal library.
    CREATE TABLE repositories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('local', 'github')),
        location TEXT NOT NULL,
        observed_head TEXT,
        observed_at TEXT,
        UNIQUE(kind, location)
    );
    CREATE TABLE personal_snapshots (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        repository TEXT NOT NULL REFERENCES repositories(id),
        commit_sha TEXT NOT NULL,
        map_path TEXT NOT NULL,
        source_path TEXT NOT NULL,
        indexed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX personal_history ON personal_snapshots(repository, sequence DESC);
    CREATE TABLE personal_attempts (
        id TEXT PRIMARY KEY,
        repository TEXT NOT NULL REFERENCES repositories(id),
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        finished_at TEXT
    );
    "#,
];

/// The two statuses a `jobs` row never leaves.
const TERMINAL_JOB: &str = "status NOT IN ('done', 'failed')";

/// One `jobs` row (#97 phase 2) -- see the migration above for what each
/// column means. JSON columns stay strings here: the store does not need
/// to know the shapes it keeps.
#[derive(Clone, Debug, PartialEq)]
pub struct JobRow {
    pub job_id: String,
    pub slug: String,
    pub commit: String,
    pub spec_json: String,
    pub class: i64,
    pub status: String,
    pub attempt: i64,
    pub epoch: i64,
    pub lease_holder: Option<String>,
    pub lease_deadline_ms: Option<i64>,
    pub queue_order: i64,
    pub snapshot_json: String,
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn save_timing(&self, job_id: &str, row: &TimingRow) -> Result<()> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.execute(
            "INSERT OR REPLACE INTO job_timings (job_id, features_json, stage_s_json, elapsed_s, peak_rss_bytes, slug, completed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                job_id,
                serde_json::to_string(&row.features)?,
                serde_json::to_string(&row.stage_s)?,
                row.elapsed_s,
                row.peak_rss_bytes.map(|bytes| bytes as i64),
                row.slug,
                crate::service::time::now_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn recent_timings(&self) -> Result<Vec<TimingRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let mut query = conn.prepare("SELECT features_json, stage_s_json, elapsed_s, peak_rss_bytes, slug FROM job_timings ORDER BY completed_at DESC, job_id DESC LIMIT 256")?;
        let rows = query.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?;
        rows.map(|row| {
            let (features, stage_s, elapsed_s, peak_rss_bytes, slug) = row?;
            Ok(TimingRow {
                features: serde_json::from_str(&features)?,
                stage_s: crate::service::eta::upgrade_stage_layout(serde_json::from_str(&stage_s)?),
                elapsed_s,
                // Negative is impossible from `wait_with_peak`, but a
                // malformed or hand-edited row must not resurrect a bogus
                // peak rather than falling back to "unknown".
                peak_rss_bytes: peak_rss_bytes.and_then(|bytes| u64::try_from(bytes).ok()),
                slug,
            })
        })
        .collect()
    }

    /// Durable derivation cache, independent of the disposable work directory.
    pub fn load_names(&self, slug: &str) -> Result<NameCache> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let mut statement = conn.prepare("SELECT fingerprint, entry_json FROM district_names WHERE slug = ?1 ORDER BY fingerprint")?;
        let rows = statement.query_map([slug], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut cache = NameCache::new();
        for row in rows {
            let (fingerprint, json) = row?;
            cache.insert(fingerprint, serde_json::from_str::<CacheEntry>(&json)?);
        }
        Ok(cache)
    }

    pub fn save_names(&self, slug: &str, cache: &NameCache) -> Result<()> {
        let mut conn = self.conn.lock().expect("store connection mutex poisoned");
        let tx = conn.transaction()?;
        for (fingerprint, entry) in cache {
            tx.execute("INSERT OR REPLACE INTO district_names (slug, fingerprint, entry_json) VALUES (?1, ?2, ?3)",
                params![slug, fingerprint, serde_json::to_string(entry)?])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create store directory {}", parent.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("open sqlite store {}", path.display()))?;
        // Worker hardening (docs/SCIP_SANDBOX.md #4.1 point 4): lock the
        // file itself down to the service's own uid, not its *directory*.
        // The directory is deliberately left alone here -- in today's
        // production deployment's layout the store's directory (`/data`, from
        // `TOLMAP_DB_PATH=/data/tolmap.sqlite3`) is an *ancestor* of
        // `TOLMAP_CACHE_DIR=/data/cache`, and a `0700`-root-owned `/data`
        // would deny the dropped-uid worker child even search permission
        // into `/data/cache/work/.../job_dir`, breaking every job outright
        // -- see `executor::harden_persistent_dir`'s doc comment for the fuller
        // version of this. Locking the file (not an ancestor of anything
        // the worker needs to reach) gets the same "even a bug that points
        // the worker here can't read it" guarantee without that collateral
        // breakage. Does not cover the `-wal`/`-shm` sidecar files WAL mode
        // below creates lazily on first write -- they inherit the
        // process's umask instead; a real gap, but a narrow one (they hold
        // only recent, not-yet-checkpointed writes, not the whole store).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                .with_context(|| format!("harden store file {}", path.display()))?;
        }
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        // WAL so a long-running index build's occasional store write does
        // not block concurrent GET /api/maps reads behind it.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        let store = Store {
            conn: Mutex::new(conn),
        };
        store.migrate()?;
        Ok(store)
    }

    /// Query commands must never initialize or migrate the on-disk database.
    pub(crate) fn open_for_query(path: &Path) -> Result<Self> {
        let conn = match std::fs::metadata(path) {
            Ok(_) => {
                let conn =
                    Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                        .with_context(|| format!("open sqlite store {}", path.display()))?;
                conn.busy_timeout(std::time::Duration::from_secs(5))?;
                let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
                if version >= PERSONAL_LIBRARY_SCHEMA_VERSION {
                    return Ok(Self {
                        conn: Mutex::new(conn),
                    });
                }
                Connection::open_in_memory()?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Connection::open_in_memory()?
            }
            Err(error) => {
                return Err(error).with_context(|| format!("open sqlite store {}", path.display()))
            }
        };
        // A missing database or one from before the personal library has no registrations.
        let empty = Self {
            conn: Mutex::new(conn),
        };
        empty.migrate()?;
        Ok(empty)
    }

    fn migrate(&self) -> Result<()> {
        let mut conn = self.conn.lock().expect("store connection mutex poisoned");
        let transaction =
            conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 = transaction.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        for (offset, migration) in MIGRATIONS.iter().enumerate() {
            let target = offset as i64 + 1;
            if version < target {
                transaction
                    .execute_batch(migration)
                    .with_context(|| format!("apply migration {target}"))?;
                transaction.pragma_update(None, "user_version", target)?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn get(&self, slug: &str, commit: &str) -> Result<Option<MapRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.query_row(
            "SELECT slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at
             FROM maps WHERE slug = ?1 AND commit_sha = ?2",
            params![slug, commit],
            row_to_map,
        )
        .optional_context()
    }

    /// The most recent indexed commit for `slug`, regardless of branch --
    /// backs `GET /api/maps/{owner}/{repo}` with no `?commit=`.
    pub fn latest(&self, slug: &str) -> Result<Option<MapRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.query_row(
            "SELECT slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at
             FROM maps WHERE slug = ?1 ORDER BY indexed_at DESC, commit_sha DESC LIMIT 1",
            params![slug],
            row_to_map,
        )
        .optional_context()
    }

    /// Every retained snapshot for a repository, newest first with stable ties.
    pub fn history(&self, slug: &str) -> Result<Vec<MapRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let mut statement = conn.prepare(
            "SELECT slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at
             FROM maps WHERE slug = ?1 ORDER BY indexed_at DESC, commit_sha DESC",
        )?;
        let rows = statement
            .query_map(params![slug], row_to_map)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Where a warm start reads its previous membership from: same branch
    /// preferred (docs/ARCHITECTURE.md: "warm-start from the most recent
    /// prior commit on the same branch"), falling back to the most recent
    /// commit on any branch when there is no same-branch history yet (e.g.
    /// the first index of a new branch) -- a cold start on day one and a
    /// stale-but-related seed on day two both beat no seed at all, and
    /// finding 4 measured warm-starting from an unrelated-but-recent
    /// commit as still a net win, not just same-branch history.
    pub fn warm_start_source(&self, slug: &str, branch: Option<&str>) -> Result<Option<MapRow>> {
        if let Some(branch) = branch {
            let conn = self.conn.lock().expect("store connection mutex poisoned");
            let by_branch = conn
                .query_row(
                    "SELECT slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at
                     FROM maps WHERE slug = ?1 AND branch = ?2 ORDER BY indexed_at DESC LIMIT 1",
                    params![slug, branch],
                    row_to_map,
                )
                .optional_context()?;
            drop(conn);
            if by_branch.is_some() {
                return Ok(by_branch);
            }
        }
        self.latest(slug)
    }

    /// Sent to the child in newest-first order so it can choose the same
    /// branch after clone without giving the child database access.
    pub fn warm_start_candidates(&self, slug: &str) -> Result<Vec<MapRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let mut statement = conn.prepare(
            "SELECT slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at
             FROM maps WHERE slug = ?1 ORDER BY indexed_at DESC"
        )?;
        let rows = statement
            .query_map(params![slug], row_to_map)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// One row per slug (its most recently indexed commit) -- `GET /api/maps`.
    pub fn list_latest(&self) -> Result<Vec<MapRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let mut statement = conn.prepare(
            "SELECT m.slug, m.owner, m.repo, m.commit_sha, m.branch, m.lang, m.files, m.districts, m.modularity, m.map_path, m.indexed_at
             FROM maps m
             WHERE NOT EXISTS (SELECT 1 FROM maps newer WHERE newer.slug = m.slug
               AND (newer.indexed_at > m.indexed_at OR (newer.indexed_at = m.indexed_at AND newer.commit_sha > m.commit_sha)))
             ORDER BY m.indexed_at DESC, m.slug ASC",
        )?;
        let rows = statement
            .query_map([], row_to_map)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Deletes indexed rows for `slug` beyond the `keep` most-recently
    /// indexed (by `indexed_at`), and removes their map files from disk --
    /// issue #23 gap 2: every `(repo, commit_sha)` ever indexed used to
    /// keep its row and its map file forever, so a service indexing one
    /// repository repeatedly grows without bound.
    ///
    /// `keep` is floored at 1: the single newest row for `slug` is always
    /// kept no matter what is passed, because it is exactly what
    /// `warm_start_source`'s branch-less fallback (and a first-ever index
    /// of a new branch) reads. Evicting it would not just lose a row, it
    /// would cost district retention on the *next* index of this repo
    /// (docs/FINDINGS.md finding 4: warm-starting Leiden from the previous
    /// membership took retention from 46% to 88% on django, at no
    /// modularity cost -- the highest-leverage result in the project).
    /// Callers that want a stricter cap should still pass 1, not 0.
    ///
    /// A commits-per-repo count, not an age or a total-bytes budget, is
    /// the policy chosen here: it is the one that makes "the newest row
    /// survives" true by construction (rank 1 of an `indexed_at DESC`
    /// ordering is always kept for any `keep >= 1`), where an age or byte
    /// budget would need a special case for "unless it is the newest" to
    /// get the same guarantee -- and it maps directly onto the growth this
    /// issue actually describes ("a service indexing a repository per
    /// commit grows without bound"), which is per-repo, not global.
    ///
    /// Called once per slug, right after that slug's `insert`
    /// (`jobs.rs::run_blocking`) -- so the bound holds continuously rather
    /// than needing a separate sweep/cron.
    pub fn prune(&self, slug: &str, keep: usize) -> Result<usize> {
        let keep = keep.max(1);
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let stale: Vec<(String, String)> = {
            let mut statement = conn.prepare(
                "SELECT commit_sha, map_path FROM maps WHERE slug = ?1 ORDER BY indexed_at DESC",
            )?;
            let rows = statement
                .query_map(params![slug], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into_iter().skip(keep).collect()
        };
        for (commit, map_path) in &stale {
            conn.execute(
                "DELETE FROM maps WHERE slug = ?1 AND commit_sha = ?2",
                params![slug, commit],
            )?;
            // Best-effort: the row is the source of truth for what is
            // "indexed" (docs/API.md), so a file already missing for
            // whatever reason should not stop the row from being pruned.
            if let Err(err) = std::fs::remove_file(map_path) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("prune: could not remove map file {map_path}: {err}");
                }
            }
            let symbols_path = Path::new(map_path).with_extension("symbols.json");
            if let Err(err) = std::fs::remove_file(&symbols_path) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "prune: could not remove symbols file {}: {err}",
                        symbols_path.display()
                    );
                }
            }
            let district_path = Path::new(map_path).with_extension("symbols");
            if let Err(err) = std::fs::remove_dir_all(&district_path) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "prune: could not remove symbols directory {}: {err}",
                        district_path.display()
                    );
                }
            }
        }
        Ok(stale.len())
    }

    // ---- durable personal web progress ------------------------------

    /// Persist personal web admission before returning the job ID.
    pub fn insert_job(&self, row: &JobRow) -> Result<()> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        let now = crate::service::time::now_rfc3339();
        conn.execute(
            "INSERT INTO jobs (job_id, slug, commit_sha, spec_json, class, status, attempt, epoch,
                               lease_holder, lease_deadline_ms, queue_order, snapshot_json,
                               created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
            params![
                row.job_id,
                row.slug,
                row.commit,
                row.spec_json,
                row.class,
                row.status,
                row.attempt,
                row.epoch,
                row.lease_holder,
                row.lease_deadline_ms,
                row.queue_order,
                row.snapshot_json,
                now,
            ],
        )?;
        Ok(())
    }

    /// A live job at `epoch` moves to `status` (`leased` or `running`)
    /// with its latest snapshot and lease holder. Guarded on the epoch, so
    /// a runner can only ever write the lease it holds.
    pub fn save_job_state(
        &self,
        job_id: &str,
        epoch: u64,
        status: &str,
        lease_holder: Option<&str>,
        lease_deadline_ms: Option<i64>,
        snapshot_json: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.execute(
            &format!(
                "UPDATE jobs SET status = ?3, lease_holder = COALESCE(?4, lease_holder),
                     lease_deadline_ms = COALESCE(?5, lease_deadline_ms), snapshot_json = ?6,
                     updated_at = ?7
                 WHERE job_id = ?1 AND epoch = ?2 AND {TERMINAL_JOB}"
            ),
            params![
                job_id,
                epoch as i64,
                status,
                lease_holder,
                lease_deadline_ms,
                snapshot_json,
                crate::service::time::now_rfc3339()
            ],
        )?;
        Ok(())
    }

    /// A job's terminal snapshot. The first terminal write wins: callers
    /// preserve the first completed or failed outcome.
    pub fn finish_job(&self, job_id: &str, status: &str, snapshot_json: &str) -> Result<()> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.execute(
            &format!(
                "UPDATE jobs SET status = ?2, lease_holder = NULL, lease_deadline_ms = NULL,
                     snapshot_json = ?3, updated_at = ?4
                 WHERE job_id = ?1 AND {TERMINAL_JOB}"
            ),
            params![
                job_id,
                status,
                snapshot_json,
                crate::service::time::now_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn job(&self, job_id: &str) -> Result<Option<JobRow>> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        conn.query_row(
            "SELECT job_id, slug, commit_sha, spec_json, class, status, attempt, epoch,
                    lease_holder, lease_deadline_ms, queue_order, snapshot_json
             FROM jobs WHERE job_id = ?1",
            params![job_id],
            row_to_job,
        )
        .optional_context()
    }

    pub fn insert(&self, row: &MapRow) -> Result<()> {
        let conn = self.conn.lock().expect("store connection mutex poisoned");
        insert_map(&conn, row)
    }
}

fn insert_map(conn: &Connection, row: &MapRow) -> Result<()> {
    conn.execute(
            "INSERT INTO maps (slug, owner, repo, commit_sha, branch, lang, files, districts, modularity, map_path, indexed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT (slug, commit_sha) DO UPDATE SET
               branch = excluded.branch, lang = excluded.lang, files = excluded.files,
               districts = excluded.districts, modularity = excluded.modularity,
               map_path = excluded.map_path, indexed_at = excluded.indexed_at",
            params![
                row.slug,
                row.owner,
                row.repo,
                row.commit,
                row.branch,
                row.lang,
                row.files,
                row.districts,
                row.modularity,
                row.map_path.to_string_lossy(),
                row.indexed_at,
            ],
        )?;
    Ok(())
}

fn row_to_map(row: &rusqlite::Row) -> rusqlite::Result<MapRow> {
    Ok(MapRow {
        slug: row.get(0)?,
        owner: row.get(1)?,
        repo: row.get(2)?,
        commit: row.get(3)?,
        branch: row.get(4)?,
        lang: row.get(5)?,
        files: row.get(6)?,
        districts: row.get(7)?,
        modularity: row.get(8)?,
        map_path: PathBuf::from(row.get::<_, String>(9)?),
        indexed_at: row.get(10)?,
    })
}

fn row_to_job(row: &rusqlite::Row) -> rusqlite::Result<JobRow> {
    Ok(JobRow {
        job_id: row.get(0)?,
        slug: row.get(1)?,
        commit: row.get(2)?,
        spec_json: row.get(3)?,
        class: row.get(4)?,
        status: row.get(5)?,
        attempt: row.get(6)?,
        epoch: row.get(7)?,
        lease_holder: row.get(8)?,
        lease_deadline_ms: row.get(9)?,
        queue_order: row.get(10)?,
        snapshot_json: row.get(11)?,
    })
}

// rusqlite's QueryReturnedNoRows is its `Option`-shaped case; the rest of
// this service wants `Result<Option<T>>` so a genuine query error is not
// silently swallowed alongside "no such row".
trait OptionalContext<T> {
    fn optional_context(self) -> Result<Option<T>>;
}

impl<T> OptionalContext<T> for rusqlite::Result<T> {
    fn optional_context(self) -> Result<Option<T>> {
        match self {
            Ok(value) => Ok(Some(value)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(err) => Err(err.into()),
        }
    }
}

/// Reads a previously-written `MapDocument` back off disk, for warm-start
/// membership lookup.
pub fn read_map_document(path: &Path) -> Result<MapDocument> {
    let raw =
        std::fs::read(path).with_context(|| format!("read map document {}", path.display()))?;
    serde_json::from_slice(&raw).with_context(|| format!("parse map document {}", path.display()))
}

/// `file -> district` out of a `MapDocument`, for
/// `pipeline::align_initial_membership`. `files[i]` and `nodes[i]` are
/// parallel arrays by construction (`geometry::compact`).
pub fn membership_by_file(document: &MapDocument) -> BTreeMap<String, usize> {
    document
        .files
        .iter()
        .cloned()
        .zip(document.nodes.iter().map(|node| node.district()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_timings_survive_store_reopen_for_online_refit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("timings.sqlite3");
        let row = TimingRow {
            features: crate::worker::RepoFeatures {
                clone_bytes: Some(1024),
                commits: Some(42),
                languages: [(
                    "py".to_owned(),
                    crate::worker::LanguageFeatures {
                        files: 12,
                        bytes: 8000,
                    },
                )]
                .into(),
                refs: None,
                install: None,
            },
            elapsed_s: 4.0,
            stage_s: vec![Some(1.0), None, Some(2.0)],
            peak_rss_bytes: Some(456_789_012),
            slug: Some("o/r".to_owned()),
        };
        Store::open(&path)
            .unwrap()
            .save_timing("job-1", &row)
            .unwrap();
        let reopened = Store::open(&path).unwrap();
        let saved = reopened.recent_timings().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].features.languages["py"].files, 12);
        assert_eq!(saved[0].stage_s, row.stage_s);
        assert_eq!(saved[0].peak_rss_bytes, Some(456_789_012));
        assert_eq!(saved[0].slug.as_deref(), Some("o/r"));
    }

    #[test]
    fn a_timing_row_with_no_peak_reads_back_as_none() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("timings.sqlite3");
        let row = TimingRow {
            features: crate::worker::RepoFeatures::default(),
            elapsed_s: 1.0,
            stage_s: vec![None],
            peak_rss_bytes: None,
            slug: None,
        };
        let store = Store::open(&path).unwrap();
        store.save_timing("job-2", &row).unwrap();
        let saved = store.recent_timings().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].peak_rss_bytes, None);
    }

    fn temp_store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("test.sqlite3")).unwrap();
        (dir, store)
    }

    fn row(slug: &str, commit: &str, indexed_at: &str, map_path: &Path) -> MapRow {
        MapRow {
            slug: slug.to_owned(),
            owner: "o".to_owned(),
            repo: "r".to_owned(),
            commit: commit.to_owned(),
            branch: Some("main".to_owned()),
            lang: "py".to_owned(),
            files: 1,
            districts: 1,
            modularity: 0.1,
            map_path: map_path.to_owned(),
            indexed_at: indexed_at.to_owned(),
        }
    }

    #[test]
    fn repository_history_keeps_all_commits_and_latest_has_stable_ties() {
        let (dir, store) = temp_store();
        for (slug, commit, date) in [
            ("o/r", "a", "2026-01-01"),
            ("o/r", "b", "2026-01-02"),
            ("o/r", "c", "2026-01-02"),
            ("o/other", "d", "2026-01-03"),
        ] {
            store
                .insert(&row(slug, commit, date, &dir.path().join(commit)))
                .unwrap();
        }
        let history = store.history("o/r").unwrap();
        assert_eq!(
            history
                .iter()
                .map(|row| row.commit.as_str())
                .collect::<Vec<_>>(),
            ["c", "b", "a"]
        );
        let latest = store.list_latest().unwrap();
        assert_eq!(latest.len(), 2);
        assert_eq!(latest[0].slug, "o/other");
        assert_eq!(latest[1].commit, "c");
        assert_eq!(store.latest("o/r").unwrap().unwrap().commit, "c");
        assert!(store.history("o/missing").unwrap().is_empty());
    }

    #[test]
    fn warm_start_candidates_are_scoped_to_the_full_owner_repository_slug() {
        let (dir, store) = temp_store();
        let owner_a_path = dir.path().join("owner-a.json");
        let owner_b_path = dir.path().join("owner-b.json");
        std::fs::write(&owner_a_path, b"owner a").unwrap();
        std::fs::write(&owner_b_path, b"owner b").unwrap();
        let mut owner_a = row("owner-a/repo", "commit-a", "2026-01-01", &owner_a_path);
        owner_a.owner = "owner-a".into();
        owner_a.repo = "repo".into();
        let mut owner_b = row("owner-b/repo", "commit-b", "2026-01-02", &owner_b_path);
        owner_b.owner = "owner-b".into();
        owner_b.repo = "repo".into();
        store.insert(&owner_a).unwrap();
        store.insert(&owner_b).unwrap();

        assert_eq!(
            store
                .warm_start_source("owner-a/repo", Some("main"))
                .unwrap()
                .unwrap()
                .commit,
            "commit-a"
        );
        assert_eq!(
            store
                .warm_start_source("owner-b/repo", Some("main"))
                .unwrap()
                .unwrap()
                .commit,
            "commit-b"
        );
        assert_eq!(
            store.warm_start_candidates("owner-a/repo").unwrap().len(),
            1
        );
        assert_eq!(
            store.warm_start_candidates("owner-b/repo").unwrap().len(),
            1
        );
    }

    #[test]
    fn prune_keeps_only_the_newest_n_and_deletes_older_map_files() {
        let (dir, store) = temp_store();
        let paths: Vec<PathBuf> = (0..3)
            .map(|i| dir.path().join(format!("map{i}.json")))
            .collect();
        for path in &paths {
            std::fs::write(path, b"{}").unwrap();
            let district_dir = path.with_extension("symbols");
            std::fs::create_dir(&district_dir).unwrap();
            std::fs::write(district_dir.join("0.json"), b"{}").unwrap();
        }
        store
            .insert(&row("o/r", "c0", "2024-01-01T00:00:00Z", &paths[0]))
            .unwrap();
        store
            .insert(&row("o/r", "c1", "2024-01-02T00:00:00Z", &paths[1]))
            .unwrap();
        store
            .insert(&row("o/r", "c2", "2024-01-03T00:00:00Z", &paths[2]))
            .unwrap();

        let pruned = store.prune("o/r", 2).unwrap();
        assert_eq!(pruned, 1);
        assert!(
            store.get("o/r", "c0").unwrap().is_none(),
            "oldest row should be pruned"
        );
        assert!(store.get("o/r", "c1").unwrap().is_some());
        assert!(store.get("o/r", "c2").unwrap().is_some());
        assert!(
            !paths[0].exists(),
            "pruned row's map file should be removed from disk"
        );
        assert!(
            !paths[0].with_extension("symbols").exists(),
            "pruned row's district symbols should be removed from disk"
        );
        assert!(paths[1].exists());
        assert!(paths[2].exists());
        assert!(paths[1].with_extension("symbols").exists());
        assert!(paths[2].with_extension("symbols").exists());
    }

    #[test]
    fn prune_never_evicts_the_newest_row_even_when_asked_to_keep_zero() {
        let (dir, store) = temp_store();
        let p0 = dir.path().join("m0.json");
        let p1 = dir.path().join("m1.json");
        std::fs::write(&p0, b"{}").unwrap();
        std::fs::write(&p1, b"{}").unwrap();
        store
            .insert(&row("o/r", "c0", "2024-01-01T00:00:00Z", &p0))
            .unwrap();
        store
            .insert(&row("o/r", "c1", "2024-01-02T00:00:00Z", &p1))
            .unwrap();

        store.prune("o/r", 0).unwrap();
        assert!(
            store.get("o/r", "c1").unwrap().is_some(),
            "the newest row must survive even when keep=0 is requested"
        );
    }

    #[test]
    fn prune_does_not_touch_other_slugs() {
        let (dir, store) = temp_store();
        let pa = dir.path().join("a.json");
        let pb = dir.path().join("b.json");
        std::fs::write(&pa, b"{}").unwrap();
        std::fs::write(&pb, b"{}").unwrap();
        store
            .insert(&row("a/a", "c0", "2024-01-01T00:00:00Z", &pa))
            .unwrap();
        store
            .insert(&row("b/b", "c0", "2024-01-01T00:00:00Z", &pb))
            .unwrap();

        store.prune("a/a", 0).unwrap();
        assert!(store.get("a/a", "c0").unwrap().is_some());
        assert!(
            store.get("b/b", "c0").unwrap().is_some(),
            "pruning one slug must not evict another slug's rows"
        );
    }

    /// Finding 4: the warm start reads the *previous* commit's membership.
    /// `jobs.rs::run_blocking` prunes right after inserting each new row --
    /// this reproduces that sequence (insert, prune, insert, prune, ...)
    /// and checks that a warm start launched after each prune still finds
    /// a row, even though the row it finds was not the very first commit
    /// ever indexed for this slug (and was itself later pruned in turn).
    #[test]
    fn warm_start_source_still_finds_a_row_after_prune_evicts_the_one_before_it() {
        let (dir, store) = temp_store();
        let p0 = dir.path().join("m0.json");
        let p1 = dir.path().join("m1.json");
        let p2 = dir.path().join("m2.json");
        for path in [&p0, &p1, &p2] {
            std::fs::write(path, b"{}").unwrap();
        }

        store
            .insert(&row("o/r", "c0", "2024-01-01T00:00:00Z", &p0))
            .unwrap();
        store.prune("o/r", 1).unwrap();

        // A job indexing c1 would warm-start from c0 here, before this
        // prune (keep=1) runs and evicts c0.
        store
            .insert(&row("o/r", "c1", "2024-01-02T00:00:00Z", &p1))
            .unwrap();
        store.prune("o/r", 1).unwrap();
        assert!(
            store.get("o/r", "c0").unwrap().is_none(),
            "c0 should have been pruned once c1 was indexed"
        );
        let source = store
            .warm_start_source("o/r", Some("main"))
            .unwrap()
            .expect("a warm start source must still exist after pruning c0");
        assert_eq!(
            source.commit, "c1",
            "warm start must find c1, the surviving row, not the pruned c0"
        );

        // A job indexing c2 would warm-start from c1 here, before this
        // prune (keep=1) runs and evicts c1 in turn.
        store
            .insert(&row("o/r", "c2", "2024-01-03T00:00:00Z", &p2))
            .unwrap();
        store.prune("o/r", 1).unwrap();
        assert!(store.get("o/r", "c1").unwrap().is_none());
        let source = store
            .warm_start_source("o/r", Some("main"))
            .unwrap()
            .expect("a warm start source must still exist after pruning c1");
        assert_eq!(
            source.commit, "c2",
            "warm start must find c2 after c1 -- its own former warm-start \
             source -- was pruned"
        );
    }
}

#[path = "personal_store.rs"]
mod personal;
pub use personal::{PersonalAttempt, PersonalSnapshot, Repository};

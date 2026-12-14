//! Shared personal repository library used by CLI and future web management.
use crate::service::{
    application_config::ApplicationConfig,
    store::{PersonalAttempt, PersonalSnapshot, Repository, Store},
};
use anyhow::{bail, ensure, Context, Result};
use clap::Args;
use serde_json::json;
use std::{
    fs::File,
    io::{self, ErrorKind},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Debug, Args)]
pub struct AddArgs {
    #[arg(required_unless_present = "scan", conflicts_with = "scan")]
    pub source: Option<String>,
    #[arg(long, conflicts_with = "name")]
    pub scan: Option<PathBuf>,
    #[arg(long)]
    pub name: Option<String>,
    #[command(flatten)]
    pub sources: SourceArgs,
}
#[derive(Clone, Debug, Default, Args, serde::Serialize)]
pub struct SourceArgs {
    #[arg(long, conflicts_with_all=["pkg","lang"])]
    pub all_sources: bool,
    #[arg(long)]
    pub pkg: Vec<String>,
    #[arg(long,value_parser=["py","go","ts","rs"])]
    pub lang: Vec<String>,
}
#[derive(Debug, Args)]
pub struct RefreshArgs {
    #[arg(conflicts_with = "repo")]
    pub name: Option<String>,
    #[arg(long)]
    pub repo: Option<String>,
    #[arg(long)]
    pub commit: Option<String>,
    #[command(flatten)]
    pub sources: SourceArgs,
}
#[derive(Debug, Args)]
pub struct StatusArgs {
    #[arg(long)]
    pub repo: Option<String>,
    #[arg(long,default_value="json",value_parser=["json","text"])]
    pub format: String,
}

pub struct Library {
    pub config: ApplicationConfig,
    pub store: Store,
}

type RepositoryState = (Option<PersonalSnapshot>, Option<PersonalAttempt>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Freshness {
    Missing,
    None,
    Unknown,
    Fresh,
    Stale,
}

impl Freshness {
    fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::None => "none",
            Self::Unknown => "unknown",
            Self::Fresh => "fresh",
            Self::Stale => "stale",
        }
    }
}

pub(crate) struct HeadObservation {
    pub head: Option<String>,
    pub observed_at: String,
    dirty: Option<bool>,
    missing: bool,
}

impl HeadObservation {
    fn sample(repo: &Repository, probe: impl FnOnce() -> Option<String>) -> Self {
        if repo.kind == "local" {
            let path = Path::new(&repo.location);
            let metadata = path.metadata();
            let exists = metadata.as_ref().is_ok_and(std::fs::Metadata::is_dir);
            let head = exists
                .then(|| read_git_output(path, &["rev-parse", "HEAD^{commit}"]))
                .flatten();
            let observed_at = crate::service::time::observation_rfc3339();
            let dirty = exists
                .then(|| {
                    read_git_output(
                        path,
                        &[
                            "--no-optional-locks",
                            "status",
                            "--porcelain=v1",
                            "--untracked-files=all",
                        ],
                    )
                    .map(|s| !s.is_empty())
                })
                .flatten();
            return Self {
                head,
                observed_at,
                dirty,
                missing: metadata.is_err_and(|e| e.kind() == ErrorKind::NotFound),
            };
        }
        let head = probe();
        Self {
            head,
            observed_at: crate::service::time::observation_rfc3339(),
            dirty: None,
            missing: false,
        }
    }

    fn classify(&self, snapshot: Option<&PersonalSnapshot>) -> (Freshness, Option<u32>) {
        let timestamps = snapshot.and_then(|snapshot| {
            let observed = chrono::DateTime::parse_from_rfc3339(&self.observed_at).ok()?;
            let indexed = chrono::DateTime::parse_from_rfc3339(&snapshot.indexed_at).ok()?;
            Some((observed, indexed))
        });
        let age = timestamps.map(|(observed, indexed)| {
            let seconds = observed.timestamp().saturating_sub(indexed.timestamp());
            u32::try_from(seconds.max(0)).unwrap_or(u32::MAX)
        });
        let freshness = match (snapshot, self.head.as_deref()) {
            _ if self.missing => Freshness::Missing,
            (None, _) => Freshness::None,
            (Some(_), None) => Freshness::Unknown,
            (Some(snapshot), Some(head)) if snapshot.commit == head => Freshness::Fresh,
            _ if timestamps.is_some_and(|(observed, indexed)| indexed > observed) => {
                Freshness::Unknown
            }
            (Some(_), Some(_)) => Freshness::Stale,
        };
        (freshness, age)
    }

    pub(crate) fn compare(
        &self,
        snapshot: Option<&PersonalSnapshot>,
        history: &Path,
    ) -> (Freshness, Option<u32>, Option<u32>) {
        let (freshness, age) = self.classify(snapshot);
        let behind = match (freshness, snapshot, self.head.as_deref()) {
            (Freshness::Fresh, _, _) => Some(0),
            (Freshness::Stale, Some(snapshot), Some(head)) => {
                commits_behind(history, &snapshot.commit, head)
            }
            _ => None,
        };
        (freshness, behind, age)
    }
}

pub(crate) fn private(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    ensure!(
        std::fs::symlink_metadata(path)?.is_dir(),
        "real storage directory required"
    );
    Ok(())
}

/// Nonblocking locks live outside removable repo directories: deleting a locked
/// inode would let another process lock a different inode for the same repo.
struct LockGuard(std::fs::File);
impl Drop for LockGuard {
    fn drop(&mut self) {
        // SAFETY: the guard owns this open file description, and LOCK_UN only
        // releases its flock; the descriptor remains valid until this drop ends.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

fn lock(path: &Path) -> Result<LockGuard> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    ensure!(
        try_lock(&file),
        "repository or job capacity is busy; retry after the current operation"
    );
    Ok(LockGuard(file))
}
fn try_lock(file: &std::fs::File) -> bool {
    (unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }) == 0
}

struct SharedLockGuard {
    _lock: LockGuard,
}

impl SharedLockGuard {
    fn try_acquire(file: File) -> io::Result<Option<Self>> {
        // SAFETY: the descriptor belongs to the open file until the call returns.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } == 0 {
            return Ok(Some(Self {
                _lock: LockGuard(file),
            }));
        }
        let error = io::Error::last_os_error();
        if error.kind() == ErrorKind::WouldBlock {
            Ok(None)
        } else {
            Err(error)
        }
    }
}

fn read_git(repo: &Path) -> std::process::Command {
    let mut command = crate::source::git(repo);
    command
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args(["-c", "core.fsmonitor=false"]);
    command
}

fn read_git_output(repo: &Path, args: &[&str]) -> Option<String> {
    let output = read_git(repo).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(std::str::from_utf8(&output.stdout).ok()?.trim().to_owned())
}

fn commits_behind(repo: &Path, indexed: &str, head: &str) -> Option<u32> {
    if !crate::source::valid_commit(indexed) || !crate::source::valid_commit(head) {
        return None;
    }
    if read_git_output(repo, &["rev-parse", "--is-shallow-repository"]).as_deref() != Some("false")
    {
        return None;
    }
    read_git_output(repo, &["merge-base", "--is-ancestor", indexed, head])?;
    read_git_output(
        repo,
        &["rev-list", "--count", &format!("{indexed}..{head}")],
    )?
    .parse()
    .ok()
}

fn git(repo: &Path, args: &[&str]) -> Result<String> {
    // Only the operation name is diagnostic; arguments and stderr may contain
    // repository data or network/helper secrets and must not enter job errors.
    let operation = args.first().copied().unwrap_or("unknown");
    let out = crate::source::git(repo)
        .args(args)
        .output()
        .with_context(|| format!("could not execute Git {operation} in {}", repo.display()))?;
    ensure!(
        out.status.success(),
        "Git {operation} failed in {} (exit {})",
        repo.display(),
        out.status
            .code()
            .map_or_else(|| "signal".into(), |code| code.to_string())
    );
    Ok(String::from_utf8(out.stdout)?.trim().into())
}
fn checkout(path: &Path) -> Result<PathBuf> {
    Ok(PathBuf::from(git(path, &["rev-parse", "--show-toplevel"])?).canonicalize()?)
}

/// Accepted forms share one identity; remote URLs never carry credentials.
pub fn github_identity(input: &str) -> Result<String> {
    let name = input
        .strip_prefix("https://github.com/")
        .or_else(|| input.strip_prefix("http://github.com/"))
        .or_else(|| input.strip_prefix("git@github.com:"))
        .unwrap_or(input);
    let name = name
        .trim_end_matches('/')
        .strip_suffix(".git")
        .unwrap_or(name.trim_end_matches('/'));
    let parts: Vec<_> = name.split('/').collect();
    ensure!(
        parts.len() == 2
            && parts.iter().all(|p| !p.is_empty()
                && *p != "."
                && *p != ".."
                && p.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))),
        "expected a checkout path or GitHub owner/name without credentials"
    );
    Ok(format!("github.com/{}", name.to_ascii_lowercase()))
}

impl Library {
    fn config(data: Option<&Path>) -> Result<ApplicationConfig> {
        let mut config = ApplicationConfig::load(data)?;
        if config.data.is_relative() {
            config.data = std::env::current_dir()?.join(&config.data);
        }
        if config.service.db_path.is_relative() {
            config.service.db_path = std::env::current_dir()?.join(&config.service.db_path);
        }
        if config.service.cache_dir.is_relative() {
            config.service.cache_dir = std::env::current_dir()?.join(&config.service.cache_dir);
        }
        Ok(config)
    }

    pub fn open_for_query(data: Option<&Path>) -> Result<Self> {
        let config = Self::config(data)?;
        let store = Store::open_for_query(&config.service.db_path)?;
        Ok(Self { config, store })
    }

    pub fn open(data: Option<&Path>) -> Result<Self> {
        let config = Self::config(data)?;
        private(&config.data)?;
        private(&config.service.db_path.with_extension("locks"))?;
        private(&config.data.join("repositories"))?;
        if let Some(p) = config.service.db_path.parent().filter(|p| !p.exists()) {
            private(p)?;
        }
        let store = Store::open(&config.service.db_path)?;
        Ok(Self { config, store })
    }
    pub fn resolve(&self, name: Option<&str>) -> Result<Repository> {
        resolve_repository(&self.store.repositories()?, name, &std::env::current_dir()?)
    }
    fn locks(&self) -> PathBuf {
        self.config.service.db_path.with_extension("locks")
    }
    fn repo_dir(&self, repo: &Repository) -> PathBuf {
        self.config.data.join("repositories").join(&repo.id)
    }
    fn repo_lock_path(&self, repo: &Repository) -> PathBuf {
        self.locks().join(format!("{}.lock", repo.id))
    }
    fn repo_lock(&self, repo: &Repository) -> Result<LockGuard> {
        lock(&self.repo_lock_path(repo))
    }
    fn slot(&self) -> Result<LockGuard> {
        for slot in 0..self.config.service.limits.max_concurrent_jobs {
            if let Ok(guard) = lock(&self.locks().join(format!("slot-{slot}.lock"))) {
                return Ok(guard);
            }
        }
        bail!("job capacity is busy; retry after the current operation")
    }
    pub fn snapshot(
        &self,
        repo: &Repository,
        commit: Option<&str>,
        snapshot_id: Option<&str>,
    ) -> Result<PersonalSnapshot> {
        ensure!(commit != Some(""), "commit selector must not be empty");
        let history = self.store.personal_history(&repo.id)?;
        let matches: Vec<_> = history
            .into_iter()
            .filter(|s| {
                commit.is_none_or(|c| s.commit.starts_with(c))
                    && snapshot_id.is_none_or(|id| s.id == id)
            })
            .collect();
        ensure!(
            !matches.is_empty(),
            "no complete snapshot for {}; run tolmap refresh {}",
            repo.name,
            repo.name
        );
        if commit.is_some() {
            let commits: std::collections::BTreeSet<_> =
                matches.iter().map(|s| s.commit.as_str()).collect();
            if commits.len() > 1 {
                bail!(
                    "ambiguous commit prefix: {}",
                    commits.into_iter().collect::<Vec<_>>().join(", ")
                );
            }
        }
        if snapshot_id.is_some() && matches.len() > 1 {
            bail!(
                "ambiguous snapshot: {}",
                matches
                    .iter()
                    .map(|s| format!("{} ({})", s.id, s.commit))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        Ok(matches.into_iter().next().unwrap())
    }
    pub fn add(&self, input: &str, name: Option<&str>, sources: &SourceArgs) -> Result<Repository> {
        let repo = self.register(input, name)?;
        self.refresh(&repo, None, sources)?;
        Ok(self
            .store
            .repositories()?
            .into_iter()
            .find(|updated| updated.id == repo.id)
            .unwrap_or(repo))
    }
    pub(crate) fn validate_source(&self, input: &str) -> Result<(&'static str, String)> {
        let local = input.starts_with(['.', '/'])
            || (Path::new(input).is_dir() && checkout(Path::new(input)).is_ok());
        let (kind, location) = if local {
            (
                "local",
                checkout(Path::new(input))?.to_string_lossy().into_owned(),
            )
        } else {
            ("github", github_identity(input)?)
        };
        if kind == "local" {
            ensure!(
                !self
                    .config
                    .data
                    .canonicalize()?
                    .starts_with(Path::new(&location)),
                "personal data root must be outside mapped checkouts"
            );
        }
        Ok((kind, location))
    }
    pub(crate) fn register(&self, input: &str, name: Option<&str>) -> Result<Repository> {
        // Registration/name allocation needs a short global lock; indexing does not.
        let registry = lock(&self.locks().join("registry.lock"))?;
        let (kind, location) = self.validate_source(input)?;
        let repos = self.store.repositories()?;
        if let Some(existing) = repos
            .iter()
            .find(|r| r.kind == kind && r.location == location)
        {
            ensure!(
                name.is_none_or(|n| n == existing.name),
                "repository is already registered as {}",
                existing.name
            );
            let existing = existing.clone();
            drop(registry);
            return Ok(existing);
        }
        if let Some(existing) = name.and_then(|n| repos.iter().find(|r| r.name == n)) {
            let _guard = self.repo_lock(existing)?;
            ensure!(
                kind == "local"
                    && existing.kind == "local"
                    && !Path::new(&existing.location).exists(),
                "name {} belongs to {}; cannot relink to {}",
                existing.name,
                existing.location,
                location
            );
            let history = self.store.personal_history(&existing.id)?;
            let last = history.first().with_context(|| {
                format!(
                    "cannot relink {} to {}: registration {} has no successful snapshot to verify",
                    existing.location, location, existing.name
                )
            })?;
            ensure!(git(Path::new(&location), &["merge-base","--is-ancestor",&last.commit,"HEAD"]).is_ok(),
                "cannot relink {} to {}: last indexed commit {} is not an ancestor of new checkout HEAD",existing.location,location,last.commit);
            self.store.relink(&existing.id, &location)?;
            let mut repo = existing.clone();
            repo.location = location;
            drop(_guard);
            drop(registry);
            return Ok(repo);
        }
        let default = if kind == "local" {
            Path::new(&location)
                .file_name()
                .context("checkout has no basename; pass --name")?
                .to_string_lossy()
                .into_owned()
        } else {
            location.strip_prefix("github.com/").unwrap().into()
        };
        let mut chosen = name.unwrap_or(&default).to_string();
        ensure!(!chosen.is_empty(), "name must not be empty");
        if repos.iter().any(|r| r.name == chosen) {
            use sha2::{Digest, Sha256};
            chosen = format!("{default}-{:x}", Sha256::digest(location.as_bytes()));
        }
        let repo = Repository {
            id: Uuid::new_v4().to_string(),
            name: chosen,
            kind: kind.into(),
            location,
            observed_head: None,
            observed_at: None,
        };
        self.store.register(&repo)?;
        drop(registry);
        Ok(repo)
    }
    fn acquire(&self, repo: &Repository, fetch: bool) -> Result<PathBuf> {
        if repo.kind == "local" {
            ensure!(
                Path::new(&repo.location).is_dir(),
                "checkout {} is missing; relink with tolmap add <new-path> --name {}",
                repo.location,
                repo.name
            );
            return Ok(PathBuf::from(&repo.location));
        }
        let root = self.repo_dir(repo);
        private(&root)?;
        let path = root.join("checkout");
        if !fetch {
            ensure!(
                path.is_dir(),
                "remote source is missing; refresh without --commit to acquire it"
            );
            return Ok(path);
        }
        if path.exists() && git(&path, &["rev-parse", "--git-dir"]).is_err() {
            if path.is_dir() {
                std::fs::remove_dir_all(&path)?;
            } else {
                std::fs::remove_file(&path)?;
            }
        }
        crate::personal_github::acquire(&root, &path, &repo.location)?;
        Ok(path)
    }
    pub fn refresh(
        &self,
        repo: &Repository,
        commit: Option<&str>,
        sources: &SourceArgs,
    ) -> Result<PersonalSnapshot> {
        self.refresh_controlled(repo, commit, sources, None)
    }
    pub(crate) fn refresh_controlled(
        &self,
        repo: &Repository,
        commit: Option<&str>,
        sources: &SourceArgs,
        control: Option<&crate::personal_index::PersonalControl>,
    ) -> Result<PersonalSnapshot> {
        let _guard = self.repo_lock(repo)?;
        let current = self
            .store
            .repositories()?
            .into_iter()
            .find(|r| r.id == repo.id)
            .context("repository was removed")?;
        let repo = &current;
        let _slot = self.slot()?;
        let attempt = Uuid::new_v4().to_string();
        self.store.personal_begin(&repo.id, &attempt)?;
        let result = (|| {
            ensure!(!control.is_some_and(|c| c.cancelled()), "cancelled");
            let mut checkout = self.acquire(repo, commit.is_none())?;
            ensure!(!control.is_some_and(|c| c.cancelled()), "cancelled");
            let revision = if repo.kind == "github" && commit.is_none() {
                "refs/remotes/origin/HEAD^{commit}"
            } else {
                "HEAD^{commit}"
            };
            let observed = git(&checkout, &["rev-parse", revision])?;
            if commit.is_none() {
                self.store.observe(&repo.id, &observed)?;
            }
            let selected = if let Some(commit) = commit {
                ensure!(
                    !commit.is_empty() && commit.bytes().all(|b| b.is_ascii_hexdigit()),
                    "--commit must identify an available immutable revision"
                );
                let revision = format!("{commit}^{{commit}}");
                if git(&checkout, &["rev-parse", "--verify", &revision]).is_err() {
                    let retained = self
                        .store
                        .personal_history(&repo.id)?
                        .into_iter()
                        .find(|s| s.commit.starts_with(commit))
                        .context("revision is unavailable in checkout and retained source")?;
                    ensure!(retained.source_path.is_dir(), "snapshot source is missing");
                    checkout = retained.source_path;
                }
                git(&checkout, &["rev-parse", "--verify", &revision])?
            } else {
                observed
            };
            let selection = serde_json::to_value(sources)?;
            for snapshot in self.store.personal_history(&repo.id)? {
                if snapshot.commit == selected
                    && snapshot.map_path.is_file()
                    && snapshot.source_path.is_dir()
                {
                    let path = snapshot.map_path.with_file_name("selection.json");
                    if path.is_file()
                        && serde_json::from_slice::<serde_json::Value>(&std::fs::read(path)?)?
                            == selection
                    {
                        return Ok(snapshot);
                    }
                }
            }
            let args = crate::personal_index::RefreshArgs {
                all_sources: sources.all_sources,
                pkg: sources.pkg.clone(),
                lang: sources.lang.clone(),
            };
            let snapshot = crate::personal_index::personal_refresh(
                checkout,
                self.repo_dir(repo),
                repo,
                &args,
                &selected,
                &self.config.service,
                control,
            )?;
            crate::incremental::atomic_write(
                &snapshot.map_path.with_file_name("selection.json"),
                &serde_json::to_vec(&selection)?,
            )?;
            Ok(snapshot)
        })();
        match &result {
            Ok(snapshot) => self.store.personal_finish(&attempt, Ok(snapshot))?,
            Err(error) => self
                .store
                .personal_finish(&attempt, Err(&format!("{error:#}")))?,
        }
        result
    }
    pub fn remove(&self, repo: &Repository) -> Result<()> {
        let _registry = lock(&self.locks().join("registry.lock"))?;
        let _guard = self.repo_lock(repo)?;
        self.store.remove_repository(&repo.id)?;
        let dir = self.repo_dir(repo);
        if dir.exists() {
            std::fs::remove_dir_all(dir)?;
        }
        let cache = self.config.service.cache_dir.join(&repo.id);
        if cache.exists() {
            std::fs::remove_dir_all(cache)?;
        }
        Ok(())
    }
    pub(crate) fn read_consistent_state(&self, repo: &Repository) -> Result<RepositoryState> {
        let path = self.repo_lock_path(repo);
        self.read_consistent_state_with(repo, || File::open(&path))
    }

    fn read_consistent_state_with(
        &self,
        repo: &Repository,
        mut open: impl FnMut() -> io::Result<File>,
    ) -> Result<RepositoryState> {
        let mut state = self.store.personal_state(&repo.id)?;
        let Some(initial) = state
            .1
            .as_ref()
            .filter(|attempt| attempt.status == "running")
        else {
            return Ok(state);
        };
        let initial_id = initial.id.clone();
        let mut after_missing = false;

        loop {
            match open() {
                Ok(file) => {
                    let Some(_guard) = SharedLockGuard::try_acquire(file)? else {
                        // A live writer has exclusive ownership.
                        return Ok(state);
                    };
                    let (snapshot, attempt) = self.store.personal_state(&repo.id)?;
                    return Ok((snapshot, attempt.map(interrupted_if_running)));
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    if after_missing {
                        let (snapshot, attempt) = state;
                        return match attempt {
                            Some(attempt) if attempt.id == initial_id => {
                                Ok((snapshot, Some(interrupted_if_running(attempt))))
                            }
                            _ => bail!("could not determine refresh state: repository lock missing for a new attempt"),
                        };
                    }
                    state = self.store.personal_state(&repo.id)?;
                    if !state
                        .1
                        .as_ref()
                        .is_some_and(|attempt| attempt.status == "running")
                    {
                        return Ok(state);
                    }
                    after_missing = true;
                }
                Err(error) => return Err(error).context("open repository refresh lock"),
            }
        }
    }

    pub(crate) fn observe_head(&self, repo: &Repository) -> HeadObservation {
        HeadObservation::sample(repo, || {
            crate::personal_github::observe_head(&repo.location)
        })
    }

    pub(crate) fn history_checkout(&self, repo: &Repository) -> PathBuf {
        if repo.kind == "local" {
            PathBuf::from(&repo.location)
        } else {
            self.repo_dir(repo).join("checkout")
        }
    }

    pub fn status(&self, repo: &Repository) -> Result<serde_json::Value> {
        self.status_with(repo, || self.observe_head(repo))
    }

    fn status_with(
        &self,
        repo: &Repository,
        probe: impl FnOnce() -> HeadObservation,
    ) -> Result<serde_json::Value> {
        let observation = probe();
        let (snapshot, attempt) = self.read_consistent_state(repo)?;
        let (freshness, commits_behind, snapshot_age_seconds) =
            observation.compare(snapshot.as_ref(), &self.history_checkout(repo));
        Ok(json!({
            "repository": repo,
            "snapshot": snapshot,
            "checkout_commit": observation.head,
            "observed_at": observation.observed_at,
            "dirty": observation.dirty,
            "freshness": freshness.as_str(),
            "commits_behind": commits_behind,
            "snapshot_age_seconds": snapshot_age_seconds,
            "attempt": attempt.map(|attempt| (attempt.status, attempt.error)),
        }))
    }

    pub(crate) fn write_disclosure(
        &self,
        repo: &Repository,
        snapshot: &PersonalSnapshot,
        mut stderr: impl io::Write,
    ) -> Result<()> {
        let observation = self.observe_head(repo);
        let (freshness, _) = observation.classify(Some(snapshot));
        writeln!(
            stderr,
            "{}: snapshot {} at {}; freshness={} dirty={} observed_at={}",
            repo.name,
            snapshot.id,
            snapshot.commit,
            freshness.as_str(),
            json!(observation.dirty),
            observation.observed_at,
        )?;
        Ok(())
    }
}

fn interrupted_if_running(mut attempt: PersonalAttempt) -> PersonalAttempt {
    if attempt.status == "running" {
        attempt.status = "failed".into();
        attempt.error = Some("interrupted writer; retry refresh".into());
    }
    attempt
}

pub fn resolve_repository(
    repos: &[Repository],
    name: Option<&str>,
    cwd: &Path,
) -> Result<Repository> {
    if let Some(name) = name {
        if let Some(repo) = repos.iter().find(|r| r.name == name) {
            return Ok(repo.clone());
        }
        let candidates: Vec<_> = repos
            .iter()
            .filter(|r| r.id == name || r.name.rsplit('/').next() == Some(name))
            .collect();
        ensure!(
            candidates.len() == 1,
            "repository {name:?} is missing or ambiguous; candidates: {}",
            candidates
                .iter()
                .map(|r| format!("{} ({})", r.name, r.id))
                .collect::<Vec<_>>()
                .join(", ")
        );
        return Ok(candidates[0].clone());
    }
    let cwd = cwd.canonicalize()?;
    repos.iter().filter(|r|r.kind=="local" && cwd.starts_with(&r.location)).max_by_key(|r|Path::new(&r.location).components().count()).cloned().context("no registered checkout contains the current directory; pass --repo NAME or tolmap add <path>")
}

pub fn resolve_map(
    map: Option<&Path>,
    repo: Option<&str>,
    commit: Option<&str>,
    snapshot: Option<&str>,
    data: Option<&Path>,
) -> Result<PathBuf> {
    if let Some(map) = map {
        ensure!(
            repo.is_none() && commit.is_none() && snapshot.is_none(),
            "--map conflicts with database snapshot selectors"
        );
        return Ok(map.to_owned());
    }
    let library = Library::open_for_query(data)?;
    let repo = library.resolve(repo)?;
    let selected = library.snapshot(&repo, commit, snapshot)?;
    library.write_disclosure(&repo, &selected, io::stderr())?;
    Ok(selected.map_path)
}

pub fn scan(folder: &Path) -> Result<Vec<PathBuf>> {
    fn visit(path: &Path, results: &mut Vec<PathBuf>) -> Result<()> {
        if std::fs::symlink_metadata(path)?.file_type().is_symlink() {
            return Ok(());
        }
        match std::fs::symlink_metadata(path.join(".git")) {
            Ok(_) => {
                if let Ok(root) = checkout(path) {
                    results.push(root);
                    return Ok(());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut entries = std::fs::read_dir(path)?.collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if entry.file_type()?.is_dir() {
                visit(&entry.path(), results)?;
            }
        }
        Ok(())
    }
    let mut roots = Vec::new();
    visit(folder, &mut roots)?;
    Ok(roots)
}

pub fn run_add(args: AddArgs, data: Option<&Path>) -> Result<()> {
    let library = Library::open(data)?;
    if let Some(folder) = args.scan {
        let mut failed = false;
        for root in scan(&folder)? {
            match library.add(&root.to_string_lossy(), None, &args.sources) {
                Ok(repo) => println!("{}", serde_json::to_string(&repo)?),
                Err(error) => {
                    failed = true;
                    eprintln!("{}: {error:#}", root.display());
                }
            }
        }
        ensure!(
            !failed,
            "one or more checkouts failed; successful registrations were retained"
        );
    } else {
        let repo = library.add(
            args.source.as_deref().unwrap(),
            args.name.as_deref(),
            &args.sources,
        )?;
        println!("{}", serde_json::to_string(&repo)?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::config::ServeConfig;

    fn library_with_history() -> (tempfile::TempDir, Library, Repository) {
        let dir = tempfile::tempdir().unwrap();
        let config = ServeConfig {
            db_path: dir.path().join("db"),
            cache_dir: dir.path().join("cache"),
            static_dir: None,
            bind: "127.0.0.1:8787".parse().unwrap(),
            ..ServeConfig::from_env()
        };
        let library = Library {
            store: Store::open(&config.db_path).unwrap(),
            config: ApplicationConfig {
                data: dir.path().into(),
                service: config,
                retain_commits_per_repo: None,
            },
        };
        let repository = repo("repo", "/repo");
        library.store.register(&repository).unwrap();
        for (id, commit) in [
            ("older", "b".repeat(40)),
            ("newer", "b".repeat(40)),
            ("other-one", format!("{}1", "a".repeat(39))),
            ("other-two", format!("{}2", "a".repeat(39))),
        ] {
            library.store.personal_begin(&repository.id, id).unwrap();
            library
                .store
                .personal_finish(
                    id,
                    Ok(&PersonalSnapshot {
                        id: id.into(),
                        repository: repository.id.clone(),
                        commit,
                        map_path: dir.path().join(id),
                        source_path: dir.path().join("source"),
                        indexed_at: String::new(),
                    }),
                )
                .unwrap();
        }
        (dir, library, repository)
    }

    #[test]
    fn snapshot_commit_selectors_reject_empty_and_ambiguous_prefixes() {
        let (_dir, library, repository) = library_with_history();
        let empty = library.snapshot(&repository, Some(""), None).unwrap_err();
        assert!(format!("{empty:#}").contains("commit selector must not be empty"));

        let ambiguous = library.snapshot(&repository, Some("a"), None).unwrap_err();
        let message = format!("{ambiguous:#}");
        assert!(message.contains("ambiguous commit prefix"));
        assert!(message.contains(&format!("{}1", "a".repeat(39))));
        assert!(message.contains(&format!("{}2", "a".repeat(39))));
    }

    #[test]
    fn snapshot_commit_selectors_keep_newest_same_commit_and_snapshot_id() {
        let (_dir, library, repository) = library_with_history();
        let prefix = library.snapshot(&repository, Some("bbb"), None).unwrap();
        assert_eq!(prefix.id, "newer");
        let full = library
            .snapshot(&repository, Some(&"b".repeat(40)), None)
            .unwrap();
        assert_eq!(full.id, "newer");
        let by_id = library.snapshot(&repository, None, Some("older")).unwrap();
        assert_eq!(by_id.id, "older");
    }

    fn repo(name: &str, path: &str) -> Repository {
        Repository {
            id: name.into(),
            name: name.into(),
            kind: "local".into(),
            location: path.into(),
            observed_head: None,
            observed_at: None,
        }
    }
    #[test]
    fn writer_finishing_between_reads_returns_new_snapshot_and_done() {
        let (_dir, writer, repo) = library_with_history();
        private(&writer.locks()).unwrap();
        let mut exclusive = Some(writer.repo_lock(&repo).unwrap());
        writer.store.personal_begin(&repo.id, "completing").unwrap();
        let reader = Library {
            store: Store::open_for_query(&writer.config.service.db_path).unwrap(),
            config: writer.config.clone(),
        };
        let mut new_snapshot = writer.snapshot(&repo, None, None).unwrap();
        new_snapshot.id = "published".into();
        new_snapshot.commit = "c".repeat(40);
        let (snapshot, attempt) = reader
            .read_consistent_state_with(&repo, || {
                writer
                    .store
                    .personal_finish("completing", Ok(&new_snapshot))
                    .unwrap();
                drop(exclusive.take().unwrap());
                File::open(reader.repo_lock_path(&repo))
            })
            .unwrap();
        assert_eq!(snapshot.unwrap().id, new_snapshot.id);
        let attempt = attempt.unwrap();
        assert_eq!(attempt.id, "completing");
        assert_eq!(attempt.status, "done");
        assert!(attempt.error.is_none());
    }

    #[test]
    fn shared_reader_blocks_writer_and_exclusive_writer_remains_running() {
        let (_dir, library, repo) = library_with_history();
        private(&library.locks()).unwrap();
        let exclusive = library.repo_lock(&repo).unwrap();
        library.store.personal_begin(&repo.id, "live").unwrap();
        let (_, attempt) = library.read_consistent_state(&repo).unwrap();
        assert_eq!(attempt.unwrap().status, "running");
        drop(exclusive);

        let path = library.repo_lock_path(&repo);
        let shared = SharedLockGuard::try_acquire(File::open(&path).unwrap())
            .unwrap()
            .unwrap();
        let Err(error) = library.repo_lock(&repo) else {
            panic!("writer acquired a lock held by a reader");
        };
        assert!(error.to_string().contains("is busy"));
        drop(shared);

        let (_, attempt) = library.read_consistent_state(&repo).unwrap();
        let attempt = attempt.unwrap();
        assert_eq!(attempt.status, "failed");
        assert_eq!(
            attempt.error.as_deref(),
            Some("interrupted writer; retry refresh")
        );
        assert_eq!(
            library
                .store
                .personal_attempt(&repo.id)
                .unwrap()
                .unwrap()
                .status,
            "running"
        );
    }

    #[test]
    fn missing_lock_reprobes_changed_attempt_and_errors_if_still_missing() {
        for writer_alive in [true, false] {
            let (_dir, library, repo) = library_with_history();
            private(&library.locks()).unwrap();
            library.store.personal_begin(&repo.id, "old").unwrap();
            let mut writer = None;
            let mut opens = 0;
            let result = library.read_consistent_state_with(&repo, || {
                opens += 1;
                let file = File::open(library.repo_lock_path(&repo));
                if opens == 1 {
                    assert_eq!(file.as_ref().unwrap_err().kind(), ErrorKind::NotFound);
                    if writer_alive {
                        writer = Some(library.repo_lock(&repo).unwrap());
                    }
                    library.store.personal_begin(&repo.id, "new").unwrap();
                }
                file
            });
            assert_eq!(opens, 2);
            if writer_alive {
                let attempt = result.unwrap().1.unwrap();
                assert_eq!(attempt.id, "new");
                assert_eq!(attempt.status, "running");
                assert!(writer.is_some());
            } else {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("could not determine refresh state"));
            }
        }
    }

    #[test]
    fn lock_open_errors_other_than_not_found_propagate() {
        let (_dir, library, repo) = library_with_history();
        library.store.personal_begin(&repo.id, "running").unwrap();
        let result = library.read_consistent_state_with(&repo, || {
            Err(io::Error::from(ErrorKind::PermissionDenied))
        });
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("open repository refresh lock"));
    }

    #[test]
    fn unreadable_local_path_is_distinct_from_missing_checkout() {
        let (dir, library, mut repo) = library_with_history();
        let file = dir.path().join("ordinary-file");
        std::fs::write(&file, "").unwrap();
        repo.location = file.join("checkout").to_string_lossy().into_owned();
        let unknown = library.status(&repo).unwrap();
        assert_eq!(unknown["freshness"], "unknown");
        assert!(unknown["checkout_commit"].is_null());
        assert!(unknown["dirty"].is_null());
        repo.location = dir.path().join("missing").to_string_lossy().into_owned();
        let missing = library.status(&repo).unwrap();
        assert_eq!(missing["freshness"], "missing");
        assert!(missing["checkout_commit"].is_null());
        assert!(missing["dirty"].is_null());
    }

    #[test]
    fn remote_observation_reads_state_after_probe_ignoring_persisted_head() {
        let (_dir, library, mut repo) = library_with_history();
        repo.kind = "github".into();
        let mut current = library.snapshot(&repo, None, None).unwrap();
        library.store.observe(&repo.id, &current.commit).unwrap();
        repo.observed_head = Some(current.commit.clone());
        let unavailable = library
            .status_with(&repo, || HeadObservation::sample(&repo, || None))
            .unwrap();
        assert_eq!(unavailable["freshness"], "unknown");
        assert!(unavailable["checkout_commit"].is_null());
        assert!(unavailable["commits_behind"].is_null());

        let observed_head = current.commit.clone();
        current.id = "new-during-probe".into();
        current.commit = "c".repeat(40);
        let status = library
            .status_with(&repo, || {
                let observation = HeadObservation {
                    head: Some(observed_head),
                    observed_at: "2000-01-01T00:00:00.000000000Z".into(),
                    dirty: None,
                    missing: false,
                };
                library.store.personal_begin(&repo.id, "published").unwrap();
                library
                    .store
                    .personal_finish("published", Ok(&current))
                    .unwrap();
                observation
            })
            .unwrap();
        assert_eq!(status["snapshot"]["id"], current.id);
        assert_eq!(status["attempt"][0], "done");
        assert_eq!(status["freshness"], "unknown");
        assert!(status["commits_behind"].is_null());
        assert_eq!(status["snapshot_age_seconds"], 0);
        assert_eq!(status["observed_at"], "2000-01-01T00:00:00.000000000Z");
        let persisted = library.store.repositories().unwrap().pop().unwrap();
        assert_eq!(persisted.observed_head, repo.observed_head);
    }

    #[test]
    fn comparison_counts_only_confirmed_ancestry_in_non_shallow_history() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "--quiet"]).unwrap();
        let commit = |name| {
            git(
                path,
                &[
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-qm",
                    name,
                ],
            )
            .unwrap();
            git(path, &["rev-parse", "HEAD"]).unwrap()
        };
        let base = commit("base");
        let middle = commit("middle");
        let tip = commit("tip");
        let mut snapshot = PersonalSnapshot {
            id: "saved".into(),
            repository: "fixture".into(),
            commit: base.clone(),
            map_path: path.join("map.json"),
            source_path: path.into(),
            indexed_at: "2026-01-01T00:00:00.800Z".into(),
        };
        let mut observation = HeadObservation {
            head: Some(tip.clone()),
            observed_at: "2026-01-01T00:00:30.200000000Z".into(),
            dirty: None,
            missing: false,
        };
        assert_eq!(
            observation.compare(Some(&snapshot), path),
            (Freshness::Stale, Some(2), Some(30))
        );
        snapshot.commit = tip.clone();
        assert_eq!(
            observation.compare(Some(&snapshot), path),
            (Freshness::Fresh, Some(0), Some(30))
        );
        observation.head = Some(middle.clone());
        assert_eq!(observation.compare(Some(&snapshot), path).1, None);
        observation.head = Some("1".repeat(40));
        assert_eq!(observation.compare(Some(&snapshot), path).1, None);

        // Both commits exist in the shallow clone, so object presence alone is insufficient.
        let clone = tempfile::tempdir().unwrap();
        git(
            clone.path(),
            &[
                "clone",
                "--depth",
                "2",
                "--no-local",
                path.to_str().unwrap(),
                ".",
            ],
        )
        .unwrap();
        assert_eq!(commits_behind(clone.path(), &middle, &tip), None);
        git(path, &["checkout", "--detach", &base]).unwrap();
        let divergent = commit("divergent");
        assert_eq!(commits_behind(path, &divergent, &tip), None);

        snapshot.indexed_at = "2026-01-01T00:00:30.300Z".into();
        observation.head = Some(middle);
        assert_eq!(
            observation.compare(Some(&snapshot), path),
            (Freshness::Unknown, None, Some(0))
        );
        snapshot.indexed_at = "invalid".into();
        assert_eq!(observation.compare(Some(&snapshot), path).2, None);
        assert_eq!(
            observation.compare(None, path),
            (Freshness::None, None, None)
        );
    }

    #[test]
    fn read_only_query_derives_interruption_without_creating_lock_or_writing_state() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let writable = Library::open(Some(&data)).unwrap();
        let repo = repo("readonly", dir.path().to_str().unwrap());
        writable.store.register(&repo).unwrap();
        writable.store.personal_begin(&repo.id, "crashed").unwrap();
        let reader = Library::open_for_query(Some(&data)).unwrap();
        let path = reader.repo_lock_path(&repo);
        assert!(!path.exists());
        let result = reader.status(&repo).unwrap();
        assert_eq!(result["attempt"][0], "failed");
        assert!(result["attempt"][1]
            .as_str()
            .unwrap()
            .contains("interrupted writer"));
        assert!(!path.exists());
        assert_eq!(
            writable
                .store
                .personal_attempt(&repo.id)
                .unwrap()
                .unwrap()
                .status,
            "running"
        );
        assert!(reader.store.observe(&repo.id, "unexpected").is_err());
    }

    #[test]
    fn failed_first_index_keeps_local_registration() {
        let root = tempfile::tempdir().unwrap();
        let checkout = root.path().join("checkout");
        std::fs::create_dir(&checkout).unwrap();
        for args in [
            vec!["init", "--quiet"],
            vec![
                "-c",
                "user.name=fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-qm",
                "initial",
            ],
        ] {
            assert!(crate::source::git(&checkout)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        let data = root.path().join("data");
        let library = Library::open(Some(&data)).unwrap();
        let sources = SourceArgs {
            pkg: vec!["missing".into()],
            lang: vec!["ts".into()],
            ..SourceArgs::default()
        };
        assert!(library
            .add(checkout.to_str().unwrap(), Some("fixture"), &sources)
            .is_err());
        let registered = library.resolve(Some("fixture")).unwrap();
        assert_eq!(registered.location, checkout.to_string_lossy());
        assert!(library
            .store
            .personal_history(&registered.id)
            .unwrap()
            .is_empty());
        assert_eq!(
            library
                .store
                .personal_attempt(&registered.id)
                .unwrap()
                .unwrap()
                .status,
            "failed"
        );
    }

    #[test]
    fn git_errors_name_the_operation_without_stderr() {
        let directory = tempfile::tempdir().unwrap();
        let error = git(directory.path(), &["rev-parse", "--show-toplevel"]).unwrap_err();
        let message = format!("{error:#}");
        assert!(message.contains("Git rev-parse failed"), "{message}");
        assert!(!message.contains("fatal:"), "{message}");
    }

    #[test]
    fn github_spellings_and_credentials() {
        for spelling in [
            "Owner/Name",
            "https://github.com/OWNER/name.git",
            "git@github.com:owner/name",
        ] {
            assert_eq!(github_identity(spelling).unwrap(), "github.com/owner/name");
        }
        for bad in [
            "https://token@github.com/owner/name",
            "https://gitlab.com/owner/name",
            "../name",
            "owner/name?token=x",
        ] {
            assert!(github_identity(bad).is_err());
        }
    }
    #[test]
    fn names_resolve_exact_then_unique_short_and_nearest_checkout() {
        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        let repos = vec![
            repo("owner/app", temp.path().to_str().unwrap()),
            repo("other/app", nested.to_str().unwrap()),
        ];
        assert!(resolve_repository(&repos, Some("app"), temp.path()).is_err());
        assert_eq!(
            resolve_repository(&repos, Some("owner/app"), temp.path())
                .unwrap()
                .id,
            "owner/app"
        );
        assert_eq!(
            resolve_repository(&repos, None, &nested).unwrap().id,
            "other/app"
        );
    }

    #[test]
    fn scan_skips_unresolvable_git_files_and_keeps_sorted_valid_checkouts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let valid = root.join("a-valid");
        std::fs::create_dir(&valid).unwrap();
        git(&valid, &["init", "--quiet"]).unwrap();

        let empty_git = root.join("b-empty-git");
        std::fs::create_dir(&empty_git).unwrap();
        std::fs::write(empty_git.join(".git"), "").unwrap();
        let nested_valid = empty_git.join("nested-valid");
        std::fs::create_dir(&nested_valid).unwrap();
        git(&nested_valid, &["init", "--quiet"]).unwrap();

        let missing_gitdir = root.join("c-missing-gitdir");
        std::fs::create_dir(&missing_gitdir).unwrap();
        std::fs::write(
            missing_gitdir.join(".git"),
            "gitdir: /path/that/does/not/exist\n",
        )
        .unwrap();

        assert_eq!(
            scan(root).unwrap(),
            vec![
                valid.canonicalize().unwrap(),
                nested_valid.canonicalize().unwrap()
            ]
        );
    }

    #[test]
    fn process_locks_are_busy_and_release_on_drop() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("lock");
        let guard = lock(&path).unwrap();
        assert!(lock(&path).is_err());
        drop(guard);
        assert!(lock(&path).is_ok());
    }

    #[test]
    fn process_lock_releases_while_a_duplicate_descriptor_is_open() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("lock");
        let guard = lock(&path).unwrap();
        let duplicate = guard.0.try_clone().unwrap();

        drop(guard);

        assert!(lock(&path).is_ok());
        drop(duplicate);
    }
}

/// Resolve a check's base through the same registry as read-only queries.
/// Explicit checkout + base retains the independent build/check workflow.
#[allow(clippy::too_many_arguments)]
pub fn resolve_check(
    checkout_path: Option<PathBuf>,
    name: Option<&str>,
    commit: Option<&str>,
    snapshot_id: Option<&str>,
    base: Option<String>,
    map: Option<PathBuf>,
    head: Option<&str>,
    data: Option<&Path>,
) -> Result<(PathBuf, String, Option<PathBuf>)> {
    if let Some(checkout) = checkout_path {
        ensure!(
            name.is_none() && commit.is_none() && snapshot_id.is_none(),
            "explicit checkout conflicts with snapshot selectors"
        );
        return Ok((
            checkout,
            base.context("explicit checkout requires --base")?,
            map,
        ));
    }
    if let Some(map) = map {
        ensure!(
            name.is_none() && commit.is_none() && snapshot_id.is_none(),
            "--map conflicts with snapshot selectors"
        );
        return Ok((
            std::env::current_dir()?,
            base.context("--map requires --base")?,
            Some(map),
        ));
    }
    let library = Library::open_for_query(data)?;
    let repo = library.resolve(name)?;
    let snapshot = library.snapshot(&repo, commit, snapshot_id)?;
    let path = if repo.kind == "local" {
        ensure!(
            Path::new(&repo.location).is_dir(),
            "checkout {} is missing",
            repo.location
        );
        PathBuf::from(&repo.location)
    } else {
        let head = head.with_context(|| remote_check_guidance(&snapshot.commit))?;
        ensure!(
            snapshot.source_path.is_dir(),
            "retained snapshot source is missing; use a local checkout: tolmap check . --base {} --report-only (omit --repo)",
            snapshot.commit
        );
        // check creates temporary detached worktrees from this retained bare source.
        ensure!(!head.starts_with('-'), "invalid --head");
        snapshot.source_path.clone()
    };
    if let Some(base) = base {
        let resolved = git(&path, &["rev-parse", &format!("{base}^{{commit}}")])?;
        ensure!(
            resolved == snapshot.commit,
            "--base must agree with the selected snapshot ({})",
            snapshot.commit
        );
    }
    Ok((path, snapshot.commit, Some(snapshot.map_path)))
}

fn remote_check_guidance(base: &str) -> String {
    format!(
        "GitHub library entry has no working-tree head; pass --head <retained-commit> to check retained source, or from your clone/worktree run: tolmap check . --base {base} --report-only (omit --repo)"
    )
}

#[cfg(test)]
mod check_resolution_tests {
    #[test]
    fn github_entry_without_head_names_both_supported_workflows() {
        let message = super::remote_check_guidance("abc123");
        assert!(message.contains("no working-tree head"));
        assert!(message.contains("--head <retained-commit>"));
        assert!(message.contains("tolmap check . --base abc123 --report-only"));
        assert!(message.contains("omit --repo"));
    }
}

/// Detached view of retained objects for build/detect. Its lifetime owns cleanup.
pub struct SourceView {
    pub path: PathBuf,
    source: PathBuf,
    _guard: LockGuard,
}
impl SourceView {
    pub fn resolve(
        name: Option<&str>,
        commit: Option<&str>,
        snapshot: Option<&str>,
        data: Option<&Path>,
    ) -> Result<Self> {
        let library = Library::open(data)?;
        let repo = library.resolve(name)?;
        let selected = library.snapshot(&repo, commit, snapshot)?;
        ensure!(selected.source_path.is_dir(), "snapshot source is missing");
        let root = library.config.data.join("work");
        private(&root)?;
        let path = root.join(&selected.id);
        let guard = lock(&library.locks().join(format!("view-{}.lock", selected.id)))?;
        if path.exists() {
            std::fs::remove_dir_all(&path)?;
        }
        git(
            &selected.source_path,
            &["worktree", "prune", "--expire", "now"],
        )?;
        git(
            &selected.source_path,
            &[
                "worktree",
                "add",
                "--detach",
                path.to_str().context("work path must be UTF-8")?,
                &selected.commit,
            ],
        )?;
        Ok(Self {
            path,
            source: selected.source_path,
            _guard: guard,
        })
    }
}
impl Drop for SourceView {
    fn drop(&mut self) {
        if let Some(path) = self.path.to_str() {
            let _ = git(&self.source, &["worktree", "remove", "--force", path]);
        }
    }
}

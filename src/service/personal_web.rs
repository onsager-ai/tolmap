//! Personal browser adapter over the CLI library and the service router.
use super::{
    error::{ApiError, ApiJson, ApiQuery},
    jobs::{JobSnapshot, JobStatus},
    store::{JobRow, PersonalAttempt, PersonalSnapshot, Repository},
};
use crate::{
    catalogue::*,
    map_pieces::{self, MapOverview, MapPiece, MapPieceQuery, SearchIndex, StoredOverview},
    personal::{Freshness, HeadObservation, Library, SourceArgs},
    personal_index::PersonalControl,
    schema::{DistrictSymbols, FreshnessState, SnapshotFreshness},
};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use rustix::fs::{open, openat, Mode, OFlags};
use serde::Deserialize;
use sha2::Digest;
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    fs::File,
    io::{self, Read},
    os::unix::fs::MetadataExt,
    path::{Path as FsPath, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};
use tower_http::compression::CompressionLayer;
use uuid::Uuid;

pub struct WebState {
    pub library: Library,
    controls: Mutex<HashMap<String, WebJob>>,
    slots: Arc<tokio::sync::Semaphore>,
    search: Mutex<Option<CachedSearch>>,
    symbols: Mutex<VecDeque<CachedDistrictSymbols>>,
}
struct WebJob {
    repository: String,
    control: Arc<PersonalControl>,
    snapshot: Arc<Mutex<JobSnapshot>>,
}

impl WebState {
    pub fn new(library: Library) -> Arc<Self> {
        Arc::new(Self {
            slots: Arc::new(tokio::sync::Semaphore::new(
                library.config.service.limits.max_concurrent_jobs,
            )),
            library,
            controls: Mutex::new(HashMap::new()),
            search: Mutex::new(None),
            symbols: Mutex::new(VecDeque::new()),
        })
    }
    fn active_job(&self, repository: &str) -> Option<(JobStatus, String, String)> {
        let snapshot = self
            .controls
            .lock()
            .unwrap()
            .values()
            .find(|job| job.repository == repository)
            .map(|job| job.snapshot.clone())?;
        let job = snapshot.lock().unwrap();
        if job.finished_at.is_some() || matches!(job.status, JobStatus::Done | JobStatus::Failed) {
            return None;
        }
        Some((job.status, job.job_id.to_string(), job.stage.clone()))
    }

    fn repository(&self, id: &str) -> Result<Repository, ApiError> {
        self.library
            .store
            .repositories()?
            .into_iter()
            .find(|r| r.id == id)
            .ok_or_else(|| ApiError::not_found("repository unavailable"))
    }
}
fn invalid(error: anyhow::Error) -> ApiError {
    ApiError::invalid_request(format!("{error:#}"))
}
fn parse_file_filter(value: &str) -> Result<BTreeSet<usize>, ApiError> {
    let entries: Vec<_> = value.split(',').collect();
    if entries.is_empty() || entries.len() > 256 || entries.iter().any(|entry| entry.is_empty()) {
        return Err(ApiError::invalid_request(
            "files must contain 1 to 256 file IDs",
        ));
    }
    entries
        .into_iter()
        .map(|entry| {
            entry
                .parse::<usize>()
                .map_err(|_| ApiError::invalid_request("files must contain non-negative integers"))
        })
        .collect()
}
fn action(path: String, method: ActionMethod) -> RepositoryAction {
    RepositoryAction { path, method }
}
fn map_url(snapshot: &PersonalSnapshot) -> String {
    format!("/snapshot/{}", snapshot.id)
}
fn snapshot_overview(
    state: &WebState,
    snapshot: &PersonalSnapshot,
) -> Result<MapOverview, ApiError> {
    let directory = snapshot_dir(&state.library.config.data, snapshot).map_err(piece_error)?;
    let map = stored_file(&directory, "map.json").map_err(piece_error)?;
    if let Some(pieces) = optional_dir(&directory, map_pieces::DIRECTORY).map_err(piece_error)? {
        stored_overview(&pieces, map)
    } else {
        let (doc, digest) = map_pieces::read_map(map).map_err(piece_error)?;
        Ok(map_pieces::overview(&doc, digest))
    }
}
fn repository_status(
    state: &WebState,
    repo: &Repository,
) -> Result<Option<RepositoryStatus>, ApiError> {
    let (_, attempt) = state
        .library
        .read_consistent_state(repo)
        .map_err(refresh_state_error)?;
    if let Some((_, id, phase)) = state.active_job(&repo.id) {
        return Ok(Some(RepositoryStatus::Indexing {
            phase,
            job_id: Some(id),
        }));
    }
    Ok(
        match attempt.as_ref().map(|attempt| attempt.status.as_str()) {
            Some("running") => Some(RepositoryStatus::Indexing {
                phase: "Indexing committed source".into(),
                job_id: None,
            }),
            Some("failed") => Some(RepositoryStatus::Failed {
                message: public_attempt_error(attempt.as_ref().and_then(|a| a.error.as_deref())),
            }),
            _ => None,
        },
    )
}

fn public_attempt_error(error: Option<&str>) -> String {
    match error {
        Some("interrupted writer" | "interrupted writer; retry refresh") => {
            "interrupted writer; retry refresh".into()
        }
        _ => "Indexing failed; retry from the repository page.".into(),
    }
}

fn refresh_state_error(_error: anyhow::Error) -> ApiError {
    ApiError::internal("could not determine repository refresh state")
}

/// Reuse the service's static handler, with personal management/read routes.
/// Public catalogue/admission handlers are not reachable here.
pub fn router(static_dir: Option<&PathBuf>, state: Arc<WebState>) -> Router {
    let loopback = state.library.config.service.bind.ip().is_loopback();
    let router = Router::new()
        .route(
            "/api/healthz",
            get(|| async { Json(serde_json::json!({"ok":true})) }),
        )
        .route("/api/maps", get(catalogue))
        .route("/api/repositories/{id}/history", get(history))
        .route("/api/repositories/{id}/refresh", post(refresh))
        .route("/api/repositories/{id}", axum::routing::delete(remove))
        .route("/api/personal/scan", get(scan))
        .route("/api/personal/index", post(add))
        .route("/api/personal/batches/{id}", get(batch))
        .route("/api/jobs/{id}", get(job))
        .route("/api/jobs/{id}/cancel", post(cancel))
        .route("/api/jobs/{id}/retry", post(retry))
        .route("/api/compare/{owner}/{id}", get(compare))
        .route("/api/compare/{owner}/{id}/lenses", get(compare_lenses))
        .route("/api/compare/{owner}/{id}/debt", get(compare_debt))
        .route("/api/maps/{owner}/{id}", get(map))
        .route("/api/maps/{owner}/{id}/query", get(query_map))
        .route("/api/maps/{owner}/{id}/{*rest}", get(map_detail))
        .route("/api/index", any(unavailable));
    super::http::static_files(router, static_dir)
        .with_state(state)
        // Response layers run from the inner router outwards: inject into
        // plaintext HTML before compression encodes the response body.
        .layer(middleware::map_response(mark_personal))
        // tower-http uses Brotli quality 4 for on-the-fly compression.
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn(move |request, next| {
            browser_requests(loopback, request, next)
        }))
}
async fn browser_requests(
    loopback: bool,
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    if loopback {
        let allowed = request
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            // `http::uri::Authority::host()` stops at `]`, so `[::1].evil:8787`
            // would pass as `[::1]`; compare the exact host text instead.
            .and_then(|host| host.rsplit_once(':'))
            .is_some_and(|(host, port)| {
                port.parse::<u16>().is_ok() && matches!(host, "localhost" | "127.0.0.1" | "[::1]")
            });
        if !allowed {
            return ApiError::new(
                StatusCode::FORBIDDEN,
                "invalid_host",
                "loopback requests require a localhost, 127.0.0.1 or [::1] Host with a port",
            )
            .into_response();
        }
    }
    if matches!(
        *request.method(),
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::PATCH
            | axum::http::Method::DELETE
    ) && !request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
        })
    {
        return ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "json_required",
            "mutating requests require Content-Type: application/json",
        )
        .into_response();
    }
    next.run(request).await
}
async fn unavailable() -> ApiError {
    ApiError::not_found("no personal API route")
}
async fn mark_personal(response: Response) -> Response {
    if !response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"text/html"))
    {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let bytes = match axum::body::to_bytes(body, 4 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(e) => return ApiError::internal(e.to_string()).into_response(),
    };
    let profile = HostProfile {
        version: 1,
        private: true,
        workspace: "Personal library".into(),
        repositories: vec![],
        actions: vec![],
        onboarding: Some(HostOnboarding {
            offered_repositories_path: "/api/personal/scan".into(),
            batch_index_path: "/api/personal/index".into(),
            batch_progress_path: "/api/personal/batches/{batch_id}".into(),
            open_sheet_parameter: "add".into(),
            install: None,
            manage_access: None,
            sign_in: None,
            authorize: None,
        }),
        embedded: None,
    };
    let injection = format!("<meta name=\"tolmap-personal\" content=\"1\"><script id=\"tolmap-host\" type=\"application/json\">{}</script></head>", serde_json::to_string(&profile).unwrap());
    let html = String::from_utf8_lossy(&bytes).replace("</head>", &injection);
    parts.headers.remove(header::CONTENT_LENGTH);
    parts
        .headers
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    Response::from_parts(parts, Body::from(html))
}
async fn catalogue(
    State(state): State<Arc<WebState>>,
) -> Result<Json<Vec<CatalogueEntry>>, ApiError> {
    tokio::task::spawn_blocking(move || read_catalogue(&state))
        .await
        .map_err(piece_error)?
}
fn read_catalogue(state: &WebState) -> Result<Json<Vec<CatalogueEntry>>, ApiError> {
    let mut entries = Vec::new();
    for repo in state.library.store.repositories()? {
        let snapshots = state.library.store.personal_history(&repo.id)?;
        let latest = snapshots.first();
        let read = latest
            .map(|snapshot| snapshot_overview(state, snapshot))
            .transpose();
        let unreadable = read.as_ref().err().map(|e| RepositoryStatus::Failed {
            message: format!("Saved map is unreadable: {}", e.body.message),
        });
        let status = repository_status(state, &repo)?;
        let status = match status {
            Some(active @ RepositoryStatus::Indexing { .. }) => Some(active),
            status => unreadable.or(status),
        };
        let doc = read.ok().flatten();
        entries.push(CatalogueEntry {
            slug: format!("personal/{}", repo.id),
            label: Some(repo.name.clone()),
            owner: "personal".into(),
            repo: repo.id.clone(),
            file: String::new(),
            files: doc.as_ref().map_or(0, |d| d.file_count as i64),
            districts: doc.as_ref().map_or(0, |d| d.districts.len() as i64),
            modularity: doc.as_ref().map_or(0., |d| d.q),
            lang: doc.map_or_else(String::new, |d| d.lang),
            source: CatalogueSource::Service,
            commit: latest.map(|s| s.commit.clone()),
            repository_id: Some(repo.id.clone()),
            latest_snapshot_id: latest.map(|s| s.id.clone()),
            indexed_at: latest.map(|s| s.indexed_at.clone()),
            snapshot_count: Some(snapshots.len() as u64),
            status,
        });
    }
    entries.sort_by(|a, b| {
        b.indexed_at
            .cmp(&a.indexed_at)
            .then_with(|| a.repository_id.cmp(&b.repository_id))
    });
    Ok(Json(entries))
}
async fn history(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<RepositoryHistory>, ApiError> {
    tokio::task::spawn_blocking(move || read_history(&state, &id))
        .await
        .map_err(piece_error)?
}
fn read_history(state: &WebState, id: &str) -> Result<Json<RepositoryHistory>, ApiError> {
    let repo = state.repository(id)?;
    let history = state.library.store.personal_history(id)?;
    let mut unreadable = false;
    let snapshots: Vec<_> = history
        .iter()
        .map(|s| {
            let doc = snapshot_overview(state, s).ok();
            unreadable |= doc.is_none();
            Ok(RepositorySnapshot {
                id: s.id.clone(),
                commit: s.commit.clone(),
                indexed_at: s.indexed_at.clone(),
                files: doc.as_ref().map_or(0, |d| d.file_count as i64),
                districts: doc.as_ref().map_or(0, |d| d.districts.len() as i64),
                core_revision: None,
                reopen: doc.map(|_| action(map_url(s), ActionMethod::Get)),
                delete_snapshot: None,
            })
        })
        .collect::<Result<_, ApiError>>()?;
    let reopen = snapshots
        .first()
        .and_then(|snapshot| snapshot.reopen.clone());
    let status = repository_status(state, &repo)?;
    let status = match status {
        Some(active @ RepositoryStatus::Indexing { .. }) => Some(active),
        _status if unreadable => Some(RepositoryStatus::Failed {
            message: "One or more saved maps are unreadable; other snapshots remain available."
                .into(),
        }),
        status => status,
    };
    Ok(Json(RepositoryHistory {
        repository_id: id.to_owned(),
        name: repo.name.clone(),
        status,
        current_core_revision: None,
        actions: RepositoryActions {
            reopen,
            reindex: Some(action(
                format!("/api/repositories/{id}/refresh"),
                ActionMethod::Post,
            )),
            delete_repository: Some(action(
                format!("/api/repositories/{id}"),
                ActionMethod::Delete,
            )),
            disconnect: None,
        },
        snapshots,
    }))
}
async fn remove(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let repo = state.repository(&id)?;
    if state.active_job(&id).is_some() {
        return Err(ApiError::busy(
            "cancel mapping before removing this repository",
        ));
    }
    tokio::task::spawn_blocking(move || state.library.remove(&repo))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
        .map_err(invalid)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct ScanQuery {
    path: String,
}
async fn scan(
    State(state): State<Arc<WebState>>,
    ApiQuery(query): ApiQuery<ScanQuery>,
) -> Result<Json<Vec<OfferedRepository>>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let repos = state.library.store.repositories()?;
        let roots = crate::personal::scan(std::path::Path::new(&query.path)).map_err(invalid)?;
        Ok(Json(
            roots
                .into_iter()
                .map(|p| {
                    let location = p.to_string_lossy().into_owned();
                    OfferedRepository {
                        provider_id: location.clone(),
                        full_name: location.clone(),
                        visibility: RepositoryVisibility::Public,
                        connected_repository_id: repos
                            .iter()
                            .find(|r| r.kind == "local" && r.location == location)
                            .map(|r| r.id.clone()),
                    }
                })
                .collect(),
        ))
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?
}

fn initial_job(id: Uuid, slug: String) -> JobSnapshot {
    JobSnapshot {
        job_id: id,
        slug,
        commit: None,
        status: JobStatus::Queued,
        stage: "Waiting to index committed source".into(),
        queue_position: None,
        started_at: super::time::now_rfc3339(),
        finished_at: None,
        error: None,
        error_code: None,
        progress: None,
        eta: None,
        eta_start_s: None,
        elapsed_s: 0.,
        stages: crate::progress::StageId::ALL
            .into_iter()
            .map(|stage| super::jobs::StageSnapshot {
                id: stage,
                label: stage.label().into(),
                state: super::jobs::StageState::Pending,
                started_at: None,
                duration_s: None,
            })
            .collect(),
        map_ready: false,
    }
}
fn start(state: Arc<WebState>, repo: Repository, batch: &str) -> Result<String, ApiError> {
    let id = Uuid::new_v4();
    let snapshot = Arc::new(Mutex::new(initial_job(id, repo.name.clone())));
    let row = JobRow {
        job_id: id.to_string(),
        slug: format!("personal-web/{batch}"),
        commit: String::new(),
        spec_json: serde_json::json!({"repository_id":repo.id}).to_string(),
        class: 0,
        status: "running".into(),
        attempt: 0,
        epoch: 0,
        lease_holder: None,
        lease_deadline_ms: None,
        queue_order: 0,
        snapshot_json: serde_json::to_string(&*snapshot.lock().unwrap()).unwrap(),
    };
    let progress_state = Arc::downgrade(&state);
    let progress_snapshot = snapshot.clone();
    let control = Arc::new(PersonalControl::new(move |event| {
        let Some(progress_state) = progress_state.upgrade() else {
            return;
        };
        let mut snapshot = progress_snapshot.lock().unwrap();
        snapshot.status = JobStatus::Indexing;
        match event {
            crate::worker::WorkerEvent::StageStarted { stage, .. } => {
                snapshot.stage = stage.label().into();
                if let Some(row) = snapshot.stages.iter_mut().find(|s| s.id == *stage) {
                    row.state = super::jobs::StageState::Running;
                }
            }
            crate::worker::WorkerEvent::StageFinished {
                stage,
                duration_s,
                success,
                ..
            } => {
                if let Some(row) = snapshot.stages.iter_mut().find(|s| s.id == *stage) {
                    row.state = if *success {
                        super::jobs::StageState::Done
                    } else {
                        super::jobs::StageState::Failed
                    };
                    row.duration_s = Some(*duration_s);
                }
            }
            crate::worker::WorkerEvent::Progress { value, .. } => {
                snapshot.stage = value.label.clone();
                snapshot.progress = Some(value.clone());
            }
            _ => return,
        }
        if let Err(e) = progress_state.library.store.save_job_state(
            &id.to_string(),
            0,
            "running",
            None,
            None,
            &serde_json::to_string(&*snapshot).unwrap(),
        ) {
            eprintln!("save personal progress: {e}");
        }
    }));
    {
        let mut controls = state.controls.lock().unwrap();
        if controls.values().any(|job| job.repository == repo.id) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "already_indexing",
                "repository is already indexing",
            ));
        }
        let limits = &state.library.config.service.limits;
        if controls.len() >= limits.max_concurrent_jobs + limits.max_queued_jobs {
            return Err(ApiError::busy("mapping queue is full"));
        }
        controls.insert(
            id.to_string(),
            WebJob {
                repository: repo.id.clone(),
                control: control.clone(),
                snapshot: snapshot.clone(),
            },
        );
    }
    if let Err(error) = state.library.store.insert_job(&row) {
        state.controls.lock().unwrap().remove(&id.to_string());
        return Err(error.into());
    }
    tokio::spawn(async move {
        let permit = state
            .slots
            .clone()
            .acquire_owned()
            .await
            .expect("web slots remain open");
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let result = (|| {
                anyhow::ensure!(!control.cancelled(), "cancelled");
                {
                    let mut snapshot = snapshot.lock().unwrap();
                    snapshot.status = JobStatus::Indexing;
                    snapshot.stage = "Indexing committed source".into();
                }
                state.library.refresh_controlled(
                    &repo,
                    None,
                    &SourceArgs::default(),
                    Some(&control),
                )
            })();
            let mut snapshot = snapshot.lock().unwrap();
            match result {
                Ok(saved) => {
                    snapshot.status = JobStatus::Done;
                    snapshot.slug = format!("snapshot/{}", saved.id);
                    snapshot.commit = Some(saved.commit);
                }
                Err(e) => {
                    snapshot.status = JobStatus::Failed;
                    snapshot.error = Some(format!("{e:#}"));
                    snapshot.error_code = Some(
                        if control.cancelled() {
                            "cancelled"
                        } else {
                            "index_failed"
                        }
                        .into(),
                    );
                }
            }
            snapshot.finished_at = Some(super::time::now_rfc3339());
            if let Err(e) = state.library.store.finish_job(
                &id.to_string(),
                if snapshot.status == JobStatus::Done {
                    "done"
                } else {
                    "failed"
                },
                &serde_json::to_string(&*snapshot).unwrap(),
            ) {
                eprintln!("finish personal job: {e}");
            }
            state.controls.lock().unwrap().remove(&id.to_string());
        })
        .await
        .unwrap_or_else(|e| eprintln!("personal job stopped: {e}"));
    });
    Ok(id.to_string())
}
async fn add(
    State(state): State<Arc<WebState>>,
    ApiJson(request): ApiJson<BatchIndexRequest>,
) -> Result<(StatusCode, Json<BatchIndexResponse>), ApiError> {
    if request.provider_ids.is_empty() {
        return Err(ApiError::invalid_request("select at least one source"));
    }
    let limits = &state.library.config.service.limits;
    let validation_state = state.clone();
    let inputs = request.provider_ids.clone();
    let sources = tokio::task::spawn_blocking(move || {
        let mut sources = std::collections::HashSet::new();
        for input in inputs {
            sources.insert(validation_state.library.validate_source(&input)?);
        }
        Ok::<_, anyhow::Error>(sources)
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?
    .map_err(invalid)?;
    if state.controls.lock().unwrap().len() + sources.len()
        > limits.max_concurrent_jobs + limits.max_queued_jobs
    {
        return Err(ApiError::busy("mapping queue is full"));
    }
    let batch_id = Uuid::new_v4().to_string();
    let mut jobs = Vec::new();
    let mut sources = std::collections::HashSet::new();
    let mut registrations = Vec::new();
    for source in request.provider_ids {
        if !sources.insert(source.clone()) {
            continue;
        }
        let registration_state = state.clone();
        let repo =
            tokio::task::spawn_blocking(move || registration_state.library.register(&source, None))
                .await
                .map_err(|e| ApiError::internal(e.to_string()))?
                .map_err(invalid)?;
        if !registrations
            .iter()
            .any(|existing: &Repository| existing.id == repo.id)
        {
            registrations.push(repo);
        }
    }
    for repo in &registrations {
        if state.active_job(&repo.id).is_some() {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "already_indexing",
                "a selected repository is already indexing",
            ));
        }
    }
    if state.controls.lock().unwrap().len() + registrations.len()
        > limits.max_concurrent_jobs + limits.max_queued_jobs
    {
        return Err(ApiError::busy("mapping queue is full"));
    }
    for repo in registrations {
        let repository_id = repo.id.clone();
        let id = start(state.clone(), repo, &batch_id)?;
        jobs.push(BatchIndexJob {
            repository_id,
            job_id: id,
        });
    }
    Ok((
        StatusCode::ACCEPTED,
        Json(BatchIndexResponse { batch_id, jobs }),
    ))
}
async fn refresh(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let repo = state.repository(&id)?;
    let job_id = start(state, repo, &Uuid::new_v4().to_string())?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({"job_id":job_id,"status":"queued"})),
    ))
}
fn read_job(state: &WebState, id: &str) -> Result<JobSnapshot, ApiError> {
    let active = state
        .controls
        .lock()
        .unwrap()
        .get(id)
        .map(|job| job.snapshot.clone());
    if let Some(active) = active {
        return Ok(active.lock().unwrap().clone());
    }
    let row = state
        .library
        .store
        .job(id)?
        .filter(|r| r.slug.starts_with("personal-web/"))
        .ok_or_else(|| ApiError::not_found("job unavailable"))?;
    let mut job: JobSnapshot =
        serde_json::from_str(&row.snapshot_json).map_err(|e| ApiError::internal(e.to_string()))?;
    if !matches!(job.status, JobStatus::Done | JobStatus::Failed) {
        job.status = JobStatus::Failed;
        job.error = Some("Web process stopped; retry from the repository page.".into());
        job.error_code = Some("server_stopping".into());
    }
    Ok(job)
}
async fn job(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<JobSnapshot>, ApiError> {
    Ok(Json(read_job(&state, &id)?))
}
async fn cancel(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<JobSnapshot>, ApiError> {
    let control = state
        .controls
        .lock()
        .unwrap()
        .get(&id)
        .map(|job| job.control.clone());
    if let Some(control) = control {
        control.stop();
    }
    Ok(Json(read_job(&state, &id)?))
}
async fn retry(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<BatchIndexResponse>, ApiError> {
    read_job(&state, &id)?;
    let row = state
        .library
        .store
        .job(&id)?
        .ok_or_else(|| ApiError::not_found("job unavailable"))?;
    let spec: serde_json::Value =
        serde_json::from_str(&row.spec_json).map_err(|e| ApiError::internal(e.to_string()))?;
    let repo = state.repository(
        spec["repository_id"]
            .as_str()
            .ok_or_else(|| ApiError::not_found("repository unavailable"))?,
    )?;
    let repository_id = repo.id.clone();
    let batch_id = Uuid::new_v4().to_string();
    let job_id = start(state, repo, &batch_id)?;
    Ok(Json(BatchIndexResponse {
        batch_id,
        jobs: vec![BatchIndexJob {
            repository_id,
            job_id,
        }],
    }))
}
async fn batch(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<BatchProgress>, ApiError> {
    let jobs: Vec<JobSnapshot> = state
        .library
        .store
        .personal_web_jobs(&format!("personal-web/{id}"))?
        .iter()
        .map(|id| read_job(&state, id))
        .collect::<Result<_, _>>()?;
    if jobs.is_empty() {
        return Err(ApiError::not_found("batch unavailable"));
    }
    Ok(Json(BatchProgress { batch_id: id, jobs }))
}
#[derive(Default, Deserialize)]
struct MapQuery {
    commit: Option<String>,
    path: Option<String>,
    district: Option<usize>,
    files: Option<String>,
    view: Option<String>,
    depth: Option<String>,
}
fn resolve_snapshot(
    state: &WebState,
    owner: &str,
    id: &str,
    commit: Option<&str>,
) -> Result<PersonalSnapshot, ApiError> {
    let snapshot = if owner == "snapshot" {
        state
            .library
            .store
            .personal_snapshot(id)?
            .ok_or_else(|| ApiError::not_found("snapshot unavailable"))?
    } else if owner == "personal" {
        let repo = state.repository(id)?;
        state
            .library
            .snapshot(&repo, commit, None)
            .map_err(invalid)?
    } else {
        return Err(ApiError::not_found("personal map unavailable"));
    };
    if commit.is_some_and(|c| c != snapshot.commit) {
        return Err(ApiError::not_found("snapshot commit mismatch"));
    }
    Ok(snapshot)
}
/// The retained snapshot of the repository behind `{owner}/{id}` at exactly
/// `commit`. No newer or nearest snapshot is substituted.
fn snapshot_at(
    state: &WebState,
    owner: &str,
    id: &str,
    commit: &str,
) -> Result<PersonalSnapshot, ApiError> {
    if !crate::source::valid_commit(commit) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "comparison_input",
            "base and head must be full commit IDs",
        ));
    }
    let repository = match owner {
        "snapshot" => {
            let snapshot = state
                .library
                .store
                .personal_snapshot(id)?
                .ok_or_else(|| ApiError::not_found("snapshot unavailable"))?;
            if snapshot.commit == commit {
                return Ok(snapshot);
            }
            snapshot.repository
        }
        "personal" => id.to_owned(),
        _ => return Err(ApiError::not_found("personal map unavailable")),
    };
    state
        .library
        .store
        .personal_history(&repository)?
        .into_iter()
        .find(|s| s.commit == commit)
        .ok_or_else(crate::comparison::unavailable)
}
/// Each snapshot retains a full clone only up to its own commit, so a base
/// snapshot's source lacks later heads. The newest snapshot's source holds
/// the history every comparison resolves against.
fn latest_source(state: &WebState, repository: &str) -> Result<PathBuf, ApiError> {
    Ok(state
        .library
        .store
        .personal_history(repository)?
        .into_iter()
        .next()
        .ok_or_else(crate::comparison::unavailable)?
        .source_path)
}
async fn compare(
    State(state): State<Arc<WebState>>,
    Path((owner, id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<crate::comparison::CompareQuery>,
) -> Result<Response, ApiError> {
    let base = snapshot_at(&state, &owner, &id, &query.base)?;
    let source = latest_source(&state, &base.repository)?;
    let cache = state.library.config.service.cache_dir.join("comparisons");
    let repository = format!("{owner}/{id}");
    let value = tokio::task::spawn_blocking(move || {
        crate::comparison::run(
            crate::comparison::Inputs {
                repository: &repository,
                repo: &source,
                base_map: &base.map_path,
                cache: &cache,
            },
            query,
        )
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}
async fn compare_lenses(
    State(state): State<Arc<WebState>>,
    Path((owner, id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<super::lens::LensCompareQuery>,
) -> Result<Response, ApiError> {
    let base = snapshot_at(&state, &owner, &id, &query.base)?;
    let head = snapshot_at(&state, &owner, &id, &query.head)?;
    let source = latest_source(&state, &base.repository)?;
    let repository = format!("{owner}/{id}");
    let value = tokio::task::spawn_blocking(move || {
        super::lens::compare_at(repository, source, base.map_path, head.map_path, query)
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}
#[derive(Deserialize)]
struct DebtCompareQuery {
    base: String,
    head: String,
}
async fn compare_debt(
    State(state): State<Arc<WebState>>,
    Path((owner, id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<DebtCompareQuery>,
) -> Result<Response, ApiError> {
    let base = snapshot_at(&state, &owner, &id, &query.base)?;
    let head = snapshot_at(&state, &owner, &id, &query.head)?;
    let source = latest_source(&state, &base.repository)?;
    let repository = format!("{owner}/{id}");
    let value = tokio::task::spawn_blocking(move || {
        super::debt::compare_debt_at(
            repository,
            source,
            base.map_path,
            head.map_path,
            query.base,
            query.head,
        )
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum PieceKind {
    Overview,
    Search,
    District,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PieceParams {
    kind: PieceKind,
    commit: Option<String>,
    q: Option<String>,
    district: Option<usize>,
}

const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

/// Resolve path components one at a time relative to the configured library.
fn snapshot_dir(data: &FsPath, snapshot: &PersonalSnapshot) -> io::Result<File> {
    let flags = READ_FLAGS | OFlags::DIRECTORY;
    let mut dir = File::from(open(data, flags, Mode::empty())?);
    for component in [
        "repositories",
        &snapshot.repository,
        "snapshots",
        &snapshot.id,
    ] {
        if FsPath::new(component)
            .file_name()
            .and_then(|leaf| leaf.to_str())
            != Some(component)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid retained snapshot path",
            ));
        }
        dir = File::from(openat(&dir, component, flags, Mode::empty())?);
    }
    Ok(dir)
}

fn stored_file(dir: &File, name: &str) -> io::Result<File> {
    let file = File::from(openat(dir, name, READ_FLAGS, Mode::empty())?);
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "regular snapshot file required",
        ));
    }
    Ok(file)
}

fn optional_dir(dir: &File, name: &str) -> io::Result<Option<File>> {
    match openat(dir, name, READ_FLAGS | OFlags::DIRECTORY, Mode::empty()) {
        Ok(dir) => Ok(Some(File::from(dir))),
        Err(rustix::io::Errno::NOENT) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn piece_error(_error: impl std::fmt::Display) -> ApiError {
    // Return no paths or contents from a private checkout.
    ApiError::not_found("saved map piece unavailable")
}

#[derive(Eq, PartialEq)]
struct FileStamp {
    dev: u64,
    inode: u64,
    len: u64,
    modified: SystemTime,
}
impl FileStamp {
    fn of(file: &File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        Ok(Self {
            dev: metadata.dev(),
            inode: metadata.ino(),
            len: metadata.len(),
            modified: metadata.modified()?,
        })
    }
}

struct CachedSearch {
    snapshot: String,
    stamp: FileStamp,
    index: Arc<SearchIndex>,
}

const SYMBOLS_CACHE_CAPACITY: usize = 4;

#[derive(Eq, PartialEq)]
struct SymbolsCacheKey {
    snapshot: String,
    district: usize,
    stamp: FileStamp,
}

struct CachedDistrictSymbols {
    key: SymbolsCacheKey,
    document: Arc<DistrictSymbols>,
}

fn load_district_symbols(
    cache: &Mutex<VecDeque<CachedDistrictSymbols>>,
    snapshot: String,
    district: usize,
    mut file: File,
) -> Result<Arc<DistrictSymbols>, ApiError> {
    let unavailable = || ApiError::not_found("saved symbols unavailable");
    let key = SymbolsCacheKey {
        snapshot,
        district,
        // Use the opened file's identity so an atomic replacement changes the key.
        stamp: FileStamp::of(&file).map_err(|_| unavailable())?,
    };
    {
        let mut cache = cache.lock().unwrap();
        if let Some(index) = cache.iter().position(|entry| entry.key == key) {
            let entry = cache.remove(index).unwrap();
            let document = Arc::clone(&entry.document);
            cache.push_front(entry);
            return Ok(document);
        }
    }

    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| unavailable())?;
    let document = Arc::new(serde_json::from_slice(&bytes).map_err(|_| unavailable())?);
    let mut cache = cache.lock().unwrap();
    cache.retain(|entry| entry.key != key);
    if cache.len() == SYMBOLS_CACHE_CAPACITY {
        cache.pop_back();
    }
    cache.push_front(CachedDistrictSymbols {
        key,
        document: Arc::clone(&document),
    });
    Ok(document)
}

fn stored_overview(pieces: &File, map: File) -> Result<MapOverview, ApiError> {
    let value: StoredOverview =
        map_pieces::read(stored_file(pieces, "overview.json").map_err(piece_error)?)
            .map_err(piece_error)?;
    let stamp = FileStamp::of(&map).map_err(piece_error)?;
    if stamp.len != value.map_bytes {
        return Err(ApiError::not_found("saved map piece unavailable"));
    }
    // Copies restored from backup may have a different mtime. Verify the
    // bytes on that path before accepting the retained pieces.
    if stamp.modified != value.modified
        && map_pieces::read_map(map).map_err(piece_error)?.1 != value.overview.map_sha256
    {
        return Err(ApiError::not_found("saved map piece unavailable"));
    }
    Ok(value.overview)
}

fn search_piece(
    state: &WebState,
    snapshot: &PersonalSnapshot,
    file: File,
    legacy: bool,
    query: &str,
) -> Result<MapPiece, ApiError> {
    if query.is_empty() {
        return Ok(MapPiece::Search(Vec::new()));
    }
    let stamp = FileStamp::of(&file).map_err(piece_error)?;
    let index = {
        // One in-process index for the most recently searched map. Its
        // descriptor is checked before a cache hit, including after remove.
        let mut cache = state.search.lock().map_err(piece_error)?;
        if let Some(saved) = cache
            .as_ref()
            .filter(|saved| saved.snapshot == snapshot.id && saved.stamp == stamp)
        {
            saved.index.clone()
        } else {
            let files = if legacy {
                let (doc, _) = map_pieces::read_map(file).map_err(piece_error)?;
                map_pieces::search_index(&doc)
            } else {
                map_pieces::read(file).map_err(piece_error)?
            };
            let index = Arc::new(SearchIndex::new(files).map_err(piece_error)?);
            *cache = Some(CachedSearch {
                snapshot: snapshot.id.clone(),
                stamp,
                index: index.clone(),
            });
            index
        }
    };
    Ok(MapPiece::Search(index.search(query)))
}

fn read_piece(
    state: &WebState,
    snapshot: &PersonalSnapshot,
    query: MapPieceQuery,
) -> Result<MapPiece, ApiError> {
    if matches!(&query, MapPieceQuery::Search { q } if q.is_empty()) {
        return Ok(MapPiece::Search(Vec::new()));
    }
    let dir = snapshot_dir(&state.library.config.data, snapshot).map_err(piece_error)?;
    let map = stored_file(&dir, "map.json").map_err(piece_error)?;
    if let Some(pieces) = optional_dir(&dir, map_pieces::DIRECTORY).map_err(piece_error)? {
        let overview = stored_overview(&pieces, map)?;
        let read = |name: &str| stored_file(&pieces, name).map_err(piece_error);
        return Ok(match query {
            MapPieceQuery::Overview => MapPiece::Overview(Box::new(overview)),
            MapPieceQuery::Search { q } => {
                return search_piece(state, snapshot, read("search.json")?, false, &q)
            }
            MapPieceQuery::District { district } => {
                if !overview.districts.contains_key(&district.to_string()) {
                    return Err(ApiError::not_found("district unavailable"));
                }
                let piece: crate::map_pieces::MapDistrictDetail =
                    map_pieces::read(read(&format!("{district}.json"))?).map_err(piece_error)?;
                if piece.district != district || !piece.fits(&overview) {
                    return Err(ApiError::not_found("saved map piece unavailable"));
                }
                let mut piece = piece;
                piece.symbols = None;
                MapPiece::District(Box::new(piece))
            }
        });
    }
    // Retained snapshots created before piece storage stay readable offline.
    if let MapPieceQuery::Search { q } = query {
        return search_piece(state, snapshot, map, true, &q);
    }
    let (doc, digest) = map_pieces::read_map(map).map_err(piece_error)?;
    Ok(match query {
        MapPieceQuery::Overview => MapPiece::Overview(Box::new(map_pieces::overview(&doc, digest))),
        MapPieceQuery::District { district } => {
            if !doc.districts.contains_key(&district.to_string()) {
                return Err(ApiError::not_found("district unavailable"));
            }
            let symbols =
                if let Some(symbol_dir) = optional_dir(&dir, "symbols").map_err(piece_error)? {
                    match stored_file(&symbol_dir, &format!("{district}.json")) {
                        Ok(file) => Some(map_pieces::read(file).map_err(piece_error)?),
                        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                        Err(error) => return Err(piece_error(error)),
                    }
                } else {
                    None
                };
            MapPiece::District(Box::new(map_pieces::district(
                &doc,
                district,
                symbols.as_ref(),
            )))
        }
        MapPieceQuery::Search { .. } => unreachable!("handled before reading the legacy map"),
    })
}

async fn query_map(
    State(state): State<Arc<WebState>>,
    Path((owner, id)): Path<(String, String)>,
    ApiQuery(params): ApiQuery<PieceParams>,
) -> Result<Response, ApiError> {
    let query = match (params.kind, params.q, params.district) {
        (PieceKind::Overview, None, None) => MapPieceQuery::Overview,
        (PieceKind::Search, Some(q), None) => {
            if q.len() > 4096 {
                return Err(ApiError::invalid_request("search query exceeds 4096 bytes"));
            }
            MapPieceQuery::Search {
                q: q.trim().to_owned(),
            }
        }
        (PieceKind::District, None, Some(district)) => MapPieceQuery::District { district },
        _ => {
            return Err(ApiError::invalid_request(
                "query parameters do not match kind",
            ))
        }
    };
    let immutable_district =
        owner == "snapshot" && matches!(&query, MapPieceQuery::District { .. });
    if !matches!(query, MapPieceQuery::Overview) && owner != "snapshot" {
        return Err(ApiError::invalid_request("exact snapshot route required"));
    }
    let snapshot = resolve_snapshot(&state, &owner, &id, params.commit.as_deref())?;
    state.repository(&snapshot.repository)?;
    tokio::task::spawn_blocking(move || {
        let piece = read_piece(&state, &snapshot, query)?;
        Ok((
            [
                (
                    header::CACHE_CONTROL.as_str(),
                    if immutable_district {
                        "private, max-age=3600, immutable"
                    } else {
                        "private, no-store"
                    },
                ),
                ("x-tolmap-snapshot", &snapshot.id),
                ("x-tolmap-repository-id", &snapshot.repository),
                ("x-tolmap-commit", &snapshot.commit),
            ],
            Json(piece),
        )
            .into_response())
    })
    .await
    .map_err(|_| ApiError::internal("saved map query stopped"))?
}

async fn map(
    State(state): State<Arc<WebState>>,
    Path((owner, id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<MapQuery>,
) -> Result<Response, ApiError> {
    let snapshot = resolve_snapshot(&state, &owner, &id, query.commit.as_deref())?;
    let directory = snapshot_dir(&state.library.config.data, &snapshot).map_err(piece_error)?;
    let file = stored_file(&directory, "map.json").map_err(piece_error)?;
    let mut response = artifact(file, Some(&snapshot.commit)).await?;
    if owner == "snapshot" {
        response.headers_mut().insert(
            "x-tolmap-repository-id",
            snapshot
                .repository
                .parse()
                .map_err(|_| ApiError::internal("invalid stored repository ID"))?,
        );
    }
    Ok(response)
}
async fn artifact(file: File, commit: Option<&str>) -> Result<Response, ApiError> {
    let bytes = tokio::task::spawn_blocking(move || {
        let mut bytes = Vec::new();
        std::io::BufReader::new(file).read_to_end(&mut bytes)?;
        Ok::<_, io::Error>(bytes)
    })
    .await
    .map_err(piece_error)?
    .map_err(piece_error)?;
    // A map's identity for stale-comparison checks. Browsers expose
    // crypto.subtle only in secure contexts, so plain-HTTP remote viewers
    // cannot hash the body themselves.
    let digest = commit.map(|_| format!("{:x}", sha2::Sha256::digest(&bytes)));
    let mut response = (
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response();
    if let (Some(commit), Some(digest)) = (commit, digest) {
        let headers = response.headers_mut();
        headers.insert(
            "x-tolmap-commit",
            commit
                .parse()
                .map_err(|_| ApiError::internal("invalid stored commit"))?,
        );
        headers.insert(
            "x-tolmap-map-sha256",
            digest.parse().expect("hex digest is a valid header value"),
        );
    }
    Ok(response)
}
fn freshness_response(
    state: &WebState,
    repo: &Repository,
    snapshot: &PersonalSnapshot,
    observation: HeadObservation,
    attempt: Option<PersonalAttempt>,
) -> SnapshotFreshness {
    let (freshness, commits_behind, snapshot_age_seconds) =
        observation.compare(Some(snapshot), &state.library.history_checkout(repo));
    let (status, job_id, failure_reason) = if let Some((job, id, _)) = state.active_job(&repo.id) {
        let status = if job == JobStatus::Queued {
            FreshnessState::Queued
        } else {
            FreshnessState::Indexing
        };
        (status, Some(id), None)
    } else {
        match attempt.as_ref().map(|attempt| attempt.status.as_str()) {
            Some("running") => (FreshnessState::Indexing, None, None),
            Some("failed") => (
                FreshnessState::Failed,
                None,
                Some(public_attempt_error(
                    attempt
                        .as_ref()
                        .and_then(|attempt| attempt.error.as_deref()),
                )),
            ),
            _ => (
                match freshness {
                    Freshness::Fresh => FreshnessState::Complete,
                    Freshness::Stale => FreshnessState::Stale,
                    Freshness::Unknown | Freshness::Missing | Freshness::None => {
                        FreshnessState::Unknown
                    }
                },
                None,
                None,
            ),
        }
    };
    SnapshotFreshness {
        indexed_commit: Some(snapshot.commit.clone()),
        requested_commit: observation.head,
        state: status,
        failure_reason,
        failure_code: None,
        retryable: status == FreshnessState::Failed,
        job_id,
        observed_at: Some(observation.observed_at),
        commits_behind,
        snapshot_age_seconds,
    }
}

fn map_freshness(
    state: &WebState,
    owner: &str,
    id: &str,
    commit: Option<&str>,
) -> Result<Json<SnapshotFreshness>, ApiError> {
    // An explicit selector identifies a retained snapshot. For an unpinned
    // repository request use the latest snapshot from the post-probe reread.
    let selected = if owner != "personal" || commit.is_some() {
        Some(resolve_snapshot(state, owner, id, commit)?)
    } else {
        None
    };
    let repo = state.repository(
        selected
            .as_ref()
            .map_or(id, |snapshot| &snapshot.repository),
    )?;
    let observation = state.library.observe_head(&repo);
    let (latest, attempt) = state
        .library
        .read_consistent_state(&repo)
        .map_err(refresh_state_error)?;
    let snapshot = selected.or(latest).ok_or_else(|| {
        ApiError::invalid_request(format!(
            "no complete snapshot for {}; run tolmap refresh {}",
            repo.name, repo.name
        ))
    })?;
    Ok(Json(freshness_response(
        state,
        &repo,
        &snapshot,
        observation,
        attempt,
    )))
}

async fn map_detail(
    State(state): State<Arc<WebState>>,
    Path((owner, id, rest)): Path<(String, String, String)>,
    ApiQuery(query): ApiQuery<MapQuery>,
) -> Result<Response, ApiError> {
    if rest == "freshness" {
        return tokio::task::spawn_blocking(move || {
            map_freshness(&state, &owner, &id, query.commit.as_deref())
                .map(IntoResponse::into_response)
        })
        .await
        .map_err(|_| ApiError::internal("saved map freshness query stopped"))?;
    }
    let snapshot = resolve_snapshot(&state, &owner, &id, query.commit.as_deref())?;
    let repository = format!("{owner}/{id}");
    match rest.as_str() {
        "symbols" => {
            let district = query
                .district
                .ok_or_else(|| ApiError::invalid_request("district required"))?;
            let files = query.files.as_deref().map(parse_file_filter).transpose()?;
            if query.view.as_deref().is_some_and(|view| view != "cards") {
                return Err(ApiError::invalid_request("unsupported symbols view"));
            }
            let cards_only = query.view.as_deref() == Some("cards");
            let top_only = match query.depth.as_deref() {
                None => false,
                Some("top") => true,
                Some(_) => return Err(ApiError::invalid_request("unsupported symbols depth")),
            };
            let dir = snapshot_dir(&state.library.config.data, &snapshot).map_err(piece_error)?;
            let symbols = optional_dir(&dir, "symbols")
                .map_err(piece_error)?
                .ok_or_else(|| ApiError::not_found("saved symbols unavailable"))?;
            let file =
                stored_file(&symbols, &format!("{district}.json")).map_err(piece_error)?;
            let mut response = if files.is_some() || cards_only || top_only {
                let filtered = tokio::task::spawn_blocking(move || {
                    let document =
                        load_district_symbols(&state.symbols, snapshot.id, district, file)?;
                    // Unscoped cards use district files, excluding remote edge endpoints.
                    let district_files = (files.is_none() && cards_only)
                        .then(|| document.files.iter().copied().collect());
                    document
                        .filter_symbols(
                            files.as_ref().or(district_files.as_ref()),
                            cards_only,
                            top_only,
                        )
                        .ok_or_else(|| ApiError::not_found("saved symbols unavailable"))
                })
                .await
                .map_err(|_| ApiError::internal("saved symbols query stopped"))??;
                Json(filtered).into_response()
            } else {
                artifact(file, None).await?
            };
            let cache_control = if owner == "snapshot" {
                "private, max-age=3600, immutable"
            } else {
                "private, no-store"
            };
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static(cache_control),
            );
            Ok(response)
        },
        "provenance" => Ok(Json(serde_json::json!({"version":crate::source::VERSION,"repository":repository,"commit":snapshot.commit})).into_response()),
        "source" => {
            let path = query.path.ok_or_else(|| ApiError::invalid_request("path required"))?;
            if query.commit.is_none() { return Err(ApiError::invalid_request("immutable commit required")); }
            let value = tokio::task::spawn_blocking(move || crate::source::read(&snapshot.source_path, &repository, &snapshot.commit, &path)).await.map_err(|e| ApiError::internal(e.to_string()))?.map_err(invalid)?;
            Ok(Json(value).into_response())
        },
        "debt" => Ok(Json(super::debt::debt_at(repository, snapshot.commit, snapshot.map_path)?).into_response()),
        "lenses" => Ok(Json(super::lens::list_at(repository, snapshot.source_path, snapshot.commit)?).into_response()),
        _ if rest.starts_with("lenses/") => Ok(Json(super::lens::resolve_at(repository, snapshot.source_path, snapshot.commit, snapshot.map_path, rest[7..].into())?).into_response()),
        _ => Err(ApiError::not_found("map detail unavailable")),
    }
}

pub async fn serve(
    data: Option<&std::path::Path>,
    addr: Option<std::net::SocketAddr>,
) -> anyhow::Result<()> {
    let mut library = Library::open(data)?;
    if let Some(addr) = addr {
        library.config.service.bind = addr;
    }
    if library.config.service.static_dir.is_none() {
        library.config.service.static_dir = Some(PathBuf::from("web/dist"));
    }
    anyhow::ensure!(
        library
            .config
            .service
            .static_dir
            .as_ref()
            .unwrap()
            .join("index.html")
            .is_file(),
        "web bundle missing; build web/ and set TOLMAP_STATIC_DIR to its dist directory"
    );
    let bind = library.config.service.bind;
    let static_dir = library.config.service.static_dir.clone();
    let state = WebState::new(library);
    let app = router(static_dir.as_ref(), state.clone());
    let listener = tokio::net::TcpListener::bind(bind).await?;
    if !bind.ip().is_loopback() {
        eprintln!("No authentication: anyone who can reach this address can read source and manage repositories.");
    }
    eprintln!("tolmap web: listening on http://{}", listener.local_addr()?);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            super::shutdown_signal().await;
            let controls: Vec<_> = state
                .controls
                .lock()
                .unwrap()
                .values()
                .map(|job| job.control.clone())
                .collect();
            for control in controls {
                control.stop();
            }
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{application_config::ApplicationConfig, config::ServeConfig, store::Store};
    use super::*;

    #[test]
    fn district_symbols_cache_reuses_documents_and_evicts_the_least_recently_used() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Mutex::new(VecDeque::new());
        let load = |district| {
            let file = File::open(dir.path().join(format!("{district}.json"))).unwrap();
            load_district_symbols(&cache, "snapshot".into(), district, file).unwrap()
        };
        for district in 0..=SYMBOLS_CACHE_CAPACITY {
            let contents = serde_json::json!({
                "district": district,
                "files": [],
                "symbol_indices": [],
                "symbols": [],
                "edges": [],
                "module_code_lines": {}
            });
            std::fs::write(
                dir.path().join(format!("{district}.json")),
                contents.to_string(),
            )
            .unwrap();
        }
        let first = load(0);
        let second = load(1);
        for district in 2..SYMBOLS_CACHE_CAPACITY {
            load(district);
        }
        assert!(Arc::ptr_eq(&first, &load(0)));
        load(SYMBOLS_CACHE_CAPACITY);
        assert_eq!(cache.lock().unwrap().len(), SYMBOLS_CACHE_CAPACITY);
        assert!(Arc::ptr_eq(&first, &load(0)));
        assert!(!Arc::ptr_eq(&second, &load(1)));
    }

    #[tokio::test]
    async fn freshness_precedence_uses_the_active_control_and_sanitized_attempt() {
        use axum::http::Request;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let library = Library::open(Some(dir.path())).unwrap();
        let checkout = dir.path().join("checkout");
        let repo = Repository {
            id: "fixture".into(),
            name: "fixture".into(),
            kind: "local".into(),
            location: checkout.to_string_lossy().into_owned(),
            observed_head: Some("a".repeat(40)),
            observed_at: None,
        };
        library.store.register(&repo).unwrap();
        let state = WebState::new(library);
        let app = router(None, state.clone());
        let read = |uri: &'static str| {
            let app = app.clone();
            async move {
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(uri)
                            .header("host", "localhost:8787")
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
                    .await
                    .unwrap();
                (
                    status,
                    serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                )
            }
        };
        let uri = "/api/maps/personal/fixture/freshness";
        let (code, body) = read(uri).await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(body["message"]
            .as_str()
            .unwrap()
            .contains("no complete snapshot"));
        assert_eq!(
            read("/api/maps/snapshot/missing/freshness").await.0,
            StatusCode::NOT_FOUND
        );

        let store = &state.library.store;
        let saved = PersonalSnapshot {
            id: "saved".into(),
            repository: repo.id.clone(),
            commit: "a".repeat(40),
            map_path: dir.path().join("map.json"),
            source_path: dir.path().join("source"),
            indexed_at: String::new(),
        };
        store.personal_begin(&repo.id, "first").unwrap();
        store.personal_finish("first", Ok(&saved)).unwrap();

        let assert_freshness = |value: &serde_json::Value, state: &str| {
            assert_eq!(value["state"], state);
            assert_eq!(value["retryable"].as_bool(), Some(state == "failed"));
            assert_eq!(value["failure_reason"].is_string(), state == "failed");
            assert!(value["requested_commit"].is_null());
            assert!(value["observed_at"].is_string());
            assert!(value["commits_behind"].is_null());
            assert!(value["snapshot_age_seconds"].is_number());
        };

        assert_freshness(&read(uri).await.1, "unknown"); // Missing checkout.
        std::fs::create_dir(&checkout).unwrap();
        // A checkout with an unborn HEAD is present but has no readable commit.
        assert!(crate::source::git(&checkout)
            .args(["init", "--quiet"])
            .status()
            .unwrap()
            .success());
        assert_freshness(&read(uri).await.1, "unknown");

        let lock_path = state
            .library
            .config
            .service
            .db_path
            .with_extension("locks")
            .join("fixture.lock");
        let writer = File::create(&lock_path).unwrap();
        rustix::fs::flock(
            &writer,
            rustix::fs::FlockOperation::NonBlockingLockExclusive,
        )
        .unwrap();
        store.personal_begin(&repo.id, "second").unwrap();
        assert_freshness(&read(uri).await.1, "indexing");
        drop(writer);

        let interrupted = read(uri).await.1;
        assert_freshness(&interrupted, "failed");
        assert_eq!(
            interrupted["failure_reason"],
            "interrupted writer; retry refresh"
        );
        assert_eq!(
            store.personal_attempt(&repo.id).unwrap().unwrap().status,
            "running"
        );

        store
            .personal_finish("second", Err("private helper output with token"))
            .unwrap();
        let failed = read(uri).await.1;
        assert_freshness(&failed, "failed");
        assert_eq!(
            failed["failure_reason"],
            "Indexing failed; retry from the repository page."
        );

        let id = Uuid::new_v4();
        let snapshot = Arc::new(Mutex::new(initial_job(id, repo.name.clone())));
        state.controls.lock().unwrap().insert(
            id.to_string(),
            WebJob {
                repository: repo.id.clone(),
                control: Arc::new(PersonalControl::new(|_| {})),
                snapshot: snapshot.clone(),
            },
        );
        for (job, expected) in [
            (JobStatus::Queued, "queued"),
            (JobStatus::Indexing, "indexing"),
        ] {
            snapshot.lock().unwrap().status = job;
            let body = read(uri).await.1;
            assert_freshness(&body, expected);
            assert_eq!(body["job_id"], id.to_string());
            let catalogue = read("/api/maps").await.1;
            assert_eq!(catalogue[0]["status"]["kind"], "indexing");
            assert_eq!(catalogue[0]["status"]["job_id"], id.to_string());
            let history = read("/api/repositories/fixture/history").await.1;
            assert_eq!(history["status"]["kind"], "indexing");
            assert_eq!(history["status"]["job_id"], id.to_string());
        }
        snapshot.lock().unwrap().status = JobStatus::Done;
        let terminal = read(uri).await.1;
        assert_freshness(&terminal, "failed");
        assert!(terminal["job_id"].is_null());
        assert!(matches!(
            repository_status(&state, &repo).unwrap(),
            Some(RepositoryStatus::Failed { .. })
        ));
    }

    #[tokio::test]
    async fn queued_cancel_publishes_no_snapshot_and_duplicate_start_is_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let config = ServeConfig {
            db_path: dir.path().join("db"),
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
        let repo = Repository {
            id: "queued".into(),
            name: "queued".into(),
            kind: "local".into(),
            location: "/missing".into(),
            observed_head: None,
            observed_at: None,
        };
        library.store.register(&repo).unwrap();
        let state = WebState::new(library);
        let permit = state
            .slots
            .clone()
            .acquire_many_owned(state.library.config.service.limits.max_concurrent_jobs as u32)
            .await
            .unwrap();
        let id = start(state.clone(), repo.clone(), "batch").unwrap();
        use tower::ServiceExt;
        let app = router(None, state.clone());
        let duplicate = app
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/repositories/queued/refresh")
                    .header("host", "localhost:8787")
                    .header("content-type", "application/json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(duplicate.status(), StatusCode::CONFLICT);
        cancel(State(state.clone()), Path(id.clone()))
            .await
            .unwrap();
        drop(permit);
        let job = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let job = read_job(&state, &id).unwrap();
                if job.status == JobStatus::Failed {
                    break job;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(job.error_code.as_deref(), Some("cancelled"));
        assert!(state
            .library
            .store
            .personal_history("queued")
            .unwrap()
            .is_empty());
        assert!(state
            .library
            .store
            .personal_attempt("queued")
            .unwrap()
            .is_none());
    }
}

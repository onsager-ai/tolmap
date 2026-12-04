use axum::{
    body::{Body, Bytes},
    extract::Request,
    http::HeaderValue,
    middleware::Next,
    response::Response,
};
use http_body::{Body as HttpBody, Frame, SizeHint};
use std::{
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
    task::{Context, Poll},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

static REQUEST_ID: AtomicU64 = AtomicU64::new(1);

pub(super) async fn observe(request: Request, next: Next) -> Response {
    let arrival = Instant::now();
    let wall_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("CI clock")
        .as_secs_f64()
        * 1_000.0;
    let id = REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let path = request.uri().path();
    let route = if path.starts_with("/snapshot/") {
        "document"
    } else if path.starts_with("/assets/") {
        "asset"
    } else if path == "/api/healthz" {
        "health"
    } else if path.starts_with("/api/maps/") && path.ends_with("/query") {
        match request.uri().query().and_then(|query| {
            query
                .split('&')
                .find_map(|param| param.strip_prefix("kind="))
        }) {
            Some("overview") => "overview",
            Some("district") => "district",
            _ => "other-query",
        }
    } else if path.starts_with("/api/") {
        "other-api"
    } else {
        "static"
    };

    let (mut parts, body) = next.run(request).await.into_parts();
    let headers_ms = arrival.elapsed().as_secs_f64() * 1_000.0;
    // Join by an inert response header, without changing request routing or
    // copying, buffering or re-encoding any response body.
    parts.headers.insert(
        "x-tolmap-trace",
        HeaderValue::from_str(&id.to_string()).expect("numeric request ID"),
    );
    let wrapped = ObservedBody {
        body,
        id,
        route,
        status: parts.status.as_u16(),
        arrival,
        wall_ms,
        headers_ms,
        first_chunk_ms: None,
        last_chunk_ms: None,
        encoded_bytes: 0,
    };
    Response::from_parts(parts, Body::new(wrapped))
}

struct ObservedBody {
    body: Body,
    id: u64,
    route: &'static str,
    status: u16,
    arrival: Instant,
    wall_ms: f64,
    headers_ms: f64,
    first_chunk_ms: Option<f64>,
    last_chunk_ms: Option<f64>,
    encoded_bytes: usize,
}

impl HttpBody for ObservedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        if let Poll::Ready(Some(Ok(ref frame))) = frame {
            if let Some(bytes) = frame.data_ref() {
                let elapsed_ms = self.arrival.elapsed().as_secs_f64() * 1_000.0;
                self.first_chunk_ms.get_or_insert(elapsed_ms);
                self.last_chunk_ms = Some(elapsed_ms);
                self.encoded_bytes += bytes.len();
            }
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

impl Drop for ObservedBody {
    fn drop(&mut self) {
        eprintln!(
            "tolmap-trace\t{}\t{}\t{}\t{:.3}\t{:.3}\t{:.3}\t{:.3}\t{}\t{:.3}",
            self.id,
            self.route,
            self.status,
            self.wall_ms,
            self.headers_ms,
            self.first_chunk_ms.unwrap_or(-1.0),
            self.last_chunk_ms.unwrap_or(-1.0),
            self.encoded_bytes,
            self.arrival.elapsed().as_secs_f64() * 1_000.0,
        );
    }
}

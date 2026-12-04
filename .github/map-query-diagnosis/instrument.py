"""Apply request logging to the disposable CI checkout."""
from pathlib import Path

manifest = Path("Cargo.toml")
source = Path("src/service/personal_web.rs")
lockfile = Path("Cargo.lock")


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError("frozen instrumentation anchor changed")
    return text.replace(old, new)


manifest.write_text(replace_once(
    manifest.read_text(), 'axum = "=0.8.9"',
    'axum = "=0.8.9"\nhttp-body = "=1.1.0"',
))
lock_text = lockfile.read_text()
start = lock_text.index('name = "tolmap"')
lockfile.write_text(lock_text[:start] + replace_once(
    lock_text[start:], ' "flate2",\n "libc",', ' "flate2",\n "http-body",\n "libc",',
))
source.write_text(replace_once(
    source.read_text(), '    let app = router(static_dir.as_ref(), state.clone());',
    '''    let app = router(static_dir.as_ref(), state.clone());
    let app = if bind.ip().is_loopback() && std::env::var_os("TOLMAP_TRACE_REQUESTS").is_some() {
        app.layer(middleware::from_fn(diagnosis::observe))
    } else {
        app
    };''',
) + '''
#[path = "../../.github/map-query-diagnosis/request.rs"]
mod diagnosis;
''')

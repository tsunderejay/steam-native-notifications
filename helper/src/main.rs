//! Local bridge: Steam CEF (plugin frontend) -> native desktop notification.
//!
//! Listens on 127.0.0.1:18099. The plugin POSTs JSON {"title", "body",
//! "image"?, "urgency"?, "actionUrl"?} to /notify. Sends go over D-Bus
//! (`gdbus call ... Notifications.Notify`, falling back to `notify-send`)
//! so the user's notification daemon (Quickshell here) renders them, with
//! urgency hints and an optional click action. When an image URL is
//! supplied (friend avatar, achievement icon, app header), a cached copy
//! is used immediately; otherwise the download gets a bounded wait (800ms)
//! before the notification is sent with the themed `steam` icon instead
//! (the download still finishes in the background to warm the cache).
//! Some daemons accept `replaces_id` without repainting the icon, so the
//! send never relies on an icon swap.
//! Only requests from the Steam UI origin
//! (https://steamloopback.host) are accepted, and cross-origin callers must
//! pass a CORS preflight (custom X-SNN header), which we only answer for
//! that origin -- arbitrary websites cannot trigger notifications through
//! it. Local processes can forge that Origin header, but anything running
//! as the user could call notify-send directly anyway.
//!
//! Hand-rolled HTTP/1.1 parsing (std only) plus `ureq`/rustls for image
//! downloads. Run directly (`cargo run --release`) or via the systemd user
//! unit installed by scripts/install.sh.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ADDR: &str = "127.0.0.1:18099";
const ALLOWED_ORIGIN: &str = "https://steamloopback.host";
/// Upper bound for the on-disk icon cache; oldest files are evicted first.
const ICON_CACHE_MAX_BYTES: u64 = 50 * 1024 * 1024;
/// How long a failed image download suppresses retries for that URL.
const ICON_FAILURE_TTL: Duration = Duration::from_secs(600);

fn main() {
    let listener = TcpListener::bind(ADDR).expect("bind 127.0.0.1:18099");
    println!("helper listening on {ADDR}");
    static ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    for stream in listener.incoming() {
        match stream {
            Ok(s) => {
                if ACTIVE.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 32 {
                    ACTIVE.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    continue;
                }
                std::thread::spawn(move || {
                    handle(s);
                    ACTIVE.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                });
            }
            Err(e) => eprintln!("accept error: {e}"),
        }
    }
}

fn icon_cache_dir() -> std::path::PathBuf {
    let base = std::env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var("HOME").ok().map(|h| std::path::PathBuf::from(h).join(".cache")))
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp"));
    base.join("steam-native-notifications").join("icons")
}

fn fnv1a64_hex(s: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn icon_extension(url: &str) -> &'static str {
    let path = url.split('?').next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("");
    match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "jpg",
        "png" => "png",
        "webp" => "webp",
        "gif" => "gif",
        _ => "jpg",
    }
}

fn is_http_url(url: &str) -> bool {
    url.starts_with("https://")
}

fn shared_agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(5)))
            .build();
        ureq::Agent::from(config)
    })
}

fn icon_cache_path(url: &str) -> std::path::PathBuf {
    icon_cache_dir().join(format!("{}.{}", fnv1a64_hex(url), icon_extension(url)))
}

/// Cached icon path if this URL was already downloaded successfully.
fn cached_icon_path(url: &str) -> Option<String> {
    if !is_http_url(url) {
        return None;
    }
    let path = icon_cache_path(url);
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() > 0 => Some(path.to_string_lossy().into_owned()),
        _ => None,
    }
}

fn downloads_inflight() -> &'static std::sync::Mutex<HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    SET.get_or_init(|| std::sync::Mutex::new(HashSet::new()))
}

fn download_failures() -> &'static std::sync::Mutex<HashMap<String, Instant>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Instant>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// True while a recent failure should suppress re-download attempts. Without
/// this, a dead/slow image URL costs a thread plus the bounded wait on
/// every single notification, forever.
fn download_failed_recently(url: &str) -> bool {
    if let Ok(mut map) = download_failures().lock() {
        match map.get(url) {
            Some(t) if t.elapsed() < ICON_FAILURE_TTL => return true,
            Some(_) => {
                map.remove(url);
            }
            None => {}
        }
    }
    false
}

fn record_download_outcome(url: &str, ok: bool) {
    if let Ok(mut map) = download_failures().lock() {
        if ok {
            map.remove(url);
        } else {
            map.insert(url.to_string(), Instant::now());
        }
    }
}

/// Evict oldest cached icons until the cache is back under the cap.
fn prune_icon_cache() {
    let dir = icon_cache_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, u64, std::path::PathBuf)> = Vec::new();
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total += meta.len();
                files.push((
                    meta.modified().unwrap_or(UNIX_EPOCH),
                    meta.len(),
                    entry.path(),
                ));
            }
        }
    }
    if total <= ICON_CACHE_MAX_BYTES {
        return;
    }
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, len, path) in files {
        if total <= ICON_CACHE_MAX_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// Download an image URL into the icon cache; returns the cached path.
/// Concurrent downloads of the same URL are coalesced: followers wait for
/// the owner's result instead of fetching (and racing writes on) a copy.
fn download_icon(url: &str) -> Option<String> {
    if !is_http_url(url) {
        return None;
    }
    if let Some(p) = cached_icon_path(url) {
        return Some(p);
    }
    if download_failed_recently(url) {
        return None;
    }
    let already_inflight = {
        let mut set = downloads_inflight().lock().ok()?;
        !set.insert(url.to_string())
    };
    if already_inflight {
        // Follower: poll for the owner's outcome (bounded by the agent's
        // own global timeout).
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(p) = cached_icon_path(url) {
                return Some(p);
            }
            if download_failed_recently(url) {
                return None;
            }
            let still_inflight = downloads_inflight()
                .lock()
                .map(|set| set.contains(url))
                .unwrap_or(false);
            if !still_inflight || Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    let result = download_icon_inner(url);
    record_download_outcome(url, result.is_some());
    if let Ok(mut set) = downloads_inflight().lock() {
        set.remove(url);
    }
    if result.is_some() {
        prune_icon_cache();
    }
    result
}

fn download_icon_inner(url: &str) -> Option<String> {
    if let Some(p) = cached_icon_path(url) {
        return Some(p);
    }
    let dir = icon_cache_dir();
    std::fs::create_dir_all(&dir).ok()?;
    let path = icon_cache_path(url);
    let mut resp = shared_agent().get(url).call().ok()?;
    match resp.headers().get("content-type") {
        Some(ct) if ct.to_str().map(|v| v.to_ascii_lowercase().starts_with("image/")).unwrap_or(false) => {}
        _ => return None,
    }
    let mut reader = resp.body_mut().as_reader().take(2_000_001);
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).ok()?;
    if bytes.is_empty() || bytes.len() > 2_000_000 {
        return None;
    }
    // Write to a temp name and rename, so a concurrent reader never sees a
    // partially-written cache file.
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = std::path::PathBuf::from(format!(
        "{}.tmp{}-{}",
        path.display(),
        std::process::id(),
        nanos
    ));
    std::fs::write(&tmp_path, &bytes).ok()?;
    if std::fs::rename(&tmp_path, &path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return None;
    }
    Some(path.to_string_lossy().into_owned())
}

fn gv_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

fn first_uint32(text: &str) -> Option<u32> {
    let start = text.find("(uint32 ")? + "(uint32 ".len();
    let digits: String = text[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn gdbus_notify(
    replaces_id: u32,
    icon: &str,
    title: &str,
    body: &str,
    urgency: Option<u8>,
    has_action: bool,
) -> Option<u32> {
    let actions = if has_action { "['default', 'Open']" } else { "[]" };
    // Icon supplied as a file path also goes in the `image-path` hint:
    // some daemons (Omarchy's shell) derive the displayed picture from
    // that hint and treat a path in the icon argument as a themed name.
    let mut hint_parts: Vec<String> = Vec::new();
    if let Some(u) = urgency {
        hint_parts.push(format!("'urgency': <byte {u}>"));
    }
    if icon.starts_with('/') {
        hint_parts.push(format!("'image-path': {}", gv_str(icon)));
    }
    let hints = format!("{{{}}}", hint_parts.join(", "));
    let out = Command::new("gdbus")
        .args([
            "call",
            "--session",
            "--dest",
            "org.freedesktop.Notifications",
            "--object-path",
            "/org/freedesktop/Notifications",
            "--method",
            "org.freedesktop.Notifications.Notify",
            "--timeout",
            "5",
            "Steam",
            &replaces_id.to_string(),
            &gv_str(icon),
            &gv_str(title),
            &gv_str(body),
            actions,
            &hints,
            "0",
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    first_uint32(&String::from_utf8_lossy(&out.stdout))
}

/// Send via D-Bus (gdbus), falling back to notify-send. Returns the
/// notification id when known (>0), or None if the send failed / id unknown.
fn send_notification(
    icon: &str,
    title: &str,
    body: &str,
    urgency: Option<u8>,
    has_action: bool,
) -> Option<u32> {
    if let Some(id) = gdbus_notify(0, icon, title, body, urgency, has_action) {
        return Some(id);
    }
    // Fallback: notify-send subprocess (no action support).
    let mut cmd = Command::new("notify-send");
    cmd.args(["-a", "Steam", "-i", icon, "-p"]);
    if let Some(u) = urgency {
        cmd.args(["-u", match u {
            2 => "critical",
            1 => "low",
            _ => "normal",
        }]);
    }
    cmd.arg("--").arg(title).arg(body);
    match cmd.output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|n| *n > 0),
        Err(_) => None,
    }
}

fn pending_actions() -> &'static std::sync::Mutex<HashMap<u32, String>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<HashMap<u32, String>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn register_action(id: u32, url: String) {
    if let Ok(mut map) = pending_actions().lock() {
        map.insert(id, url);
    }
}

fn ensure_monitor() {
    static STARTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    STARTED.get_or_init(|| {
        std::thread::spawn(monitor_loop);
    });
}

fn monitor_loop() {
    use std::io::BufRead;
    loop {
        let child = Command::new("gdbus")
            .args([
                "monitor",
                "--session",
                "--dest",
                "org.freedesktop.Notifications",
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn();
        match child {
            Ok(mut ch) => {
                if let Some(out) = ch.stdout.take() {
                    let reader = std::io::BufReader::new(out);
                    for line in reader.lines() {
                        let Ok(line) = line else { break };
                        handle_monitor_line(&line);
                    }
                }
                let _ = ch.wait();
            }
            Err(e) => eprintln!("monitor spawn failed: {e}"),
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

fn handle_monitor_line(line: &str) {
    if line.contains("ActionInvoked") {
        if let Some(id) = first_uint32(line) {
            let url = pending_actions().lock().ok().and_then(|mut m| m.remove(&id));
            if line.contains("'default'") {
                if let Some(url) = url {
                    println!("helper ACTION: opening {url} for id={id}");
                    let _ = Command::new("xdg-open")
                        .arg(&url)
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn();
                }
            }
        }
    } else if line.contains("NotificationClosed") {
        if let Some(id) = first_uint32(line) {
            if let Ok(mut m) = pending_actions().lock() {
                m.remove(&id);
            }
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn respond(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    origin: Option<&str>,
    body: &[u8],
    keep_alive: bool,
) {
    let mut head = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Length: {}\r\nConnection: {}\r\n",
        body.len(),
        if keep_alive { "keep-alive" } else { "close" }
    );
    if origin == Some(ALLOWED_ORIGIN) {
        head.push_str(&format!(
            "Access-Control-Allow-Origin: {ALLOWED_ORIGIN}\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type, x-snn\r\nVary: Origin\r\n"
        ));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn handle(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    // Serve sequential requests on one connection (HTTP/1.1 keep-alive):
    // the frontend reuses its pooled loopback connection instead of paying
    // a TCP setup per notification. `leftover` carries any pipelined bytes
    // already read past the previous request. Idle pooled connections are
    // released by the 5s read timeout.
    let mut leftover: Vec<u8> = Vec::new();
    while handle_one(&mut stream, &mut leftover) {}
}

/// Handles one request; returns true if the connection stays open for the next.
fn handle_one(stream: &mut TcpStream, leftover: &mut Vec<u8>) -> bool {
    // Read request header block.
    let mut buf: Vec<u8> = std::mem::take(leftover);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return false;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return false,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };

    let head_text = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head_text.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let origin = headers.get("origin").map(|s| s.as_str());
    // HTTP/1.1 defaults to keep-alive; honor an explicit close. Keep-alive
    // is only safe once any request body has been fully consumed, so early
    // error responses (body unread) close the connection instead.
    let want_keep_alive = !matches!(
        headers.get("connection").map(|s| s.as_str()),
        Some(v) if v.eq_ignore_ascii_case("close")
    );
    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    if method == "GET" && path == "/health" {
        respond(stream, 200, "OK", origin, b"ok", want_keep_alive && content_length == 0);
        return want_keep_alive && content_length == 0;
    }

    match method {
        "OPTIONS" => {
            let keep_alive = want_keep_alive && content_length == 0;
            respond(stream, 204, "No Content", origin, b"", keep_alive);
            return keep_alive;
        }
        "POST" => {}
        _ => {
            respond(stream, 405, "Method Not Allowed", origin, b"", false);
            return false;
        }
    }
    if path != "/notify" {
        respond(stream, 404, "Not Found", origin, b"", false);
        return false;
    }
    if let Some(o) = origin {
        if o != ALLOWED_ORIGIN {
            respond(stream, 403, "Forbidden", origin, b"", false);
            return false;
        }
    }

    // Read body per Content-Length.
    if content_length > 64 * 1024 {
        respond(stream, 413, "Content Too Large", origin, b"", false);
        return false;
    }
    let mut body: Vec<u8> = buf[header_end..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    if body.len() > content_length {
        leftover.extend_from_slice(&body[content_length..]);
    }
    body.truncate(content_length);
    // The connection is reusable only if the full body arrived.
    let keep_alive = want_keep_alive && body.len() == content_length;

    let text = String::from_utf8_lossy(&body).into_owned();
    if !text.trim_start().starts_with('{') {
        respond(stream, 400, "Bad Request", origin, b"", keep_alive);
        return keep_alive;
    }
    let title = json_string_field(&text, "title").filter(|s| !s.is_empty());
    let title = title.as_deref().unwrap_or("Steam");
    let body_text = json_string_field(&text, "body").unwrap_or_default();
    let image_url = json_string_field(&text, "image");
    let action_url = json_string_field(&text, "actionUrl").filter(|u| u.starts_with("https://"));
    let urgency: Option<u8> = match json_string_field(&text, "urgency").as_deref() {
        Some("critical") => Some(2),
        Some("low") => Some(1),
        _ => None,
    };
    // Fast path: image already cached (or no image) -> single send.
    // Slow path: bounded wait for the download, then a single send.
    let cached_icon = image_url.as_deref().and_then(cached_icon_path);
    let mut icon = cached_icon.clone().unwrap_or_else(|| "steam".to_string());
    // Uncached image: give the download a bounded chance to finish so the
    // notification can be sent once with the real icon. Some daemons accept
    // replaces_id without repainting the icon, so we never rely on a swap.
    // On timeout the download continues in the background to warm the cache.
    if cached_icon.is_none() {
        if let Some(url) = image_url.as_deref().filter(|u| is_http_url(u) && !download_failed_recently(u)) {
            let url_owned = url.to_string();
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _ = tx.send(download_icon(&url_owned));
            });
            if let Ok(Some(path)) = rx.recv_timeout(Duration::from_millis(800)) {
                icon = path;
            }
        }
    }
    let has_action = action_url.is_some();

    let sent_id = send_notification(&icon, title, &body_text, urgency, has_action);
    println!("helper POST: {title} {body_text} icon={icon} urgency={urgency:?} action={has_action}");

    if let (Some(url), Some(id)) = (&action_url, sent_id) {
        if id > 0 {
            register_action(id, url.clone());
            ensure_monitor();
        }
    }

    respond(stream, 200, "OK", origin, b"ok", keep_alive);
    keep_alive
}

/// Extract a JSON string value for `key`, handling standard escapes.
/// Deliberately minimal, but correct for well-formed objects such as
/// those produced by `JSON.stringify` in the plugin frontend.
fn json_string_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut search_from = 0;
    while let Some(rel) = text[search_from..].find(&needle) {
        let after_key = search_from + rel + needle.len();
        let rest = text[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            return parse_json_string(after_colon.trim_start());
        }
        search_from = after_key;
    }
    None
}

fn parse_json_string(s: &str) -> Option<String> {
    let chars: Vec<char> = s.chars().collect();
    if chars.first() != Some(&'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = 1;
    while i < chars.len() {
        match chars[i] {
            '"' => return Some(out),
            '\\' => {
                i += 1;
                let esc = *chars.get(i)?;
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000C}'),
                    'u' => {
                        let cp = read_hex4(&chars, i + 1)?;
                        i += 4;
                        if (0xD800..0xDC00).contains(&cp) {
                            // High surrogate: expect a following \uDC00-\uDFFF.
                            if chars.get(i + 1) == Some(&'\\') && chars.get(i + 2) == Some(&'u') {
                                if let Some(lo) = read_hex4(&chars, i + 3) {
                                    if (0xDC00..0xE000).contains(&lo) {
                                        let c = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                                        out.push(char::from_u32(c).unwrap_or('\u{FFFD}'));
                                        i += 6;
                                        continue;
                                    }
                                }
                            }
                            out.push('\u{FFFD}');
                        } else {
                            out.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
                        }
                    }
                    _ => return None,
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    None
}

fn read_hex4(chars: &[char], start: usize) -> Option<u32> {
    let hex: String = chars.get(start..start + 4)?.iter().collect();
    if hex.len() < 4 {
        return None;
    }
    u32::from_str_radix(&hex, 16).ok()
}

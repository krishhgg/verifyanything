//! A minimal HTTP/1.1 server: one request per connection.
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::Duration;

use crate::json;
use crate::store::Store;

pub const MAX_VALUE: usize = 8 * 1024 * 1024;
pub const MAX_KEY: usize = 512;

pub struct Response {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

fn text(status: u16, body: impl Into<String>) -> Response {
    Response { status, content_type: "text/plain; charset=utf-8", body: body.into().into_bytes() }
}

fn json_body(status: u16, body: String) -> Response {
    Response { status, content_type: "application/json", body: body.into_bytes() }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    }
}

fn percent_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(out)
}

/// A key from the URL: percent-decoded UTF-8, 1 to 512 bytes.
fn decode_key(raw: &str) -> Result<String, Response> {
    let bytes = percent_decode(raw).ok_or_else(|| text(400, "bad percent escape in key\n"))?;
    let key = String::from_utf8(bytes).map_err(|_| text(400, "keys must be UTF-8\n"))?;
    if key.is_empty() || key.len() > MAX_KEY {
        return Err(text(400, format!("keys are 1 to {MAX_KEY} bytes\n")));
    }
    Ok(key)
}

/// A query parameter, percent-decoded like a key (a + stays a +). None when it is missing; an error when it
/// cannot be decoded.
fn query_param(query: &str, name: &str) -> Result<Option<String>, Response> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == name {
            let bytes = percent_decode(v).ok_or_else(|| text(400, format!("bad percent escape in {name}\n")))?;
            return String::from_utf8(bytes).map(Some).map_err(|_| text(400, format!("{name} must be UTF-8\n")));
        }
    }
    Ok(None)
}

fn route(method: &str, target: &str, body: Vec<u8>, store: &Mutex<Store>) -> Response {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let io_error = |e: io::Error| text(500, format!("storage error: {e}\n"));
    match (method, path) {
        ("GET", "/stats") => {
            let s = store.lock().unwrap();
            json_body(200, format!("{{\"keys\":{},\"log_bytes\":{},\"stale_records\":{}}}\n", s.len(), s.log_bytes(), s.stale()))
        }
        ("POST", "/compact") => {
            let mut s = store.lock().unwrap();
            match s.compact() {
                Ok(()) => json_body(200, format!("{{\"keys\":{},\"log_bytes\":{}}}\n", s.len(), s.log_bytes())),
                Err(e) => io_error(e),
            }
        }
        ("GET", "/keys") => {
            let prefix = match query_param(query, "prefix") {
                Ok(p) => p.unwrap_or_default(),
                Err(r) => return r,
            };
            let keys = store.lock().unwrap().keys(&prefix);
            let items: Vec<String> = keys.iter().map(|k| json::string(k)).collect();
            json_body(200, format!("[{}]\n", items.join(",")))
        }
        ("GET", "/export") => {
            let s = store.lock().unwrap();
            let mut out = String::new();
            for (k, v) in s.entries() {
                out.push_str(&format!("{{\"key\":{},\"value\":{}}}\n", json::string(k), json::string(v)));
            }
            Response { status: 200, content_type: "application/x-ndjson", body: out.into_bytes() }
        }
        (_, p) if p.starts_with("/kv/") => {
            let key = match decode_key(&p[4..]) {
                Ok(k) => k,
                Err(r) => return r,
            };
            match method {
                "GET" => match store.lock().unwrap().get(&key) {
                    Some(v) => Response { status: 200, content_type: "text/plain; charset=utf-8", body: v.into_bytes() },
                    None => text(404, "no such key\n"),
                },
                "PUT" => {
                    let Ok(value) = String::from_utf8(body) else { return text(400, "values must be UTF-8 text\n") };
                    match store.lock().unwrap().put(&key, &value) {
                        Ok(()) => text(204, ""),
                        Err(e) => io_error(e),
                    }
                }
                "DELETE" => match store.lock().unwrap().delete(&key) {
                    Ok(()) => text(204, ""),
                    Err(e) => io_error(e),
                },
                _ => text(405, "use GET, PUT, or DELETE\n"),
            }
        }
        ("POST", p) if p.starts_with("/incr/") => {
            let key = match decode_key(&p[6..]) {
                Ok(k) => k,
                Err(r) => return r,
            };
            let raw = String::from_utf8_lossy(&body).trim().to_string();
            let delta = if raw.is_empty() { 1 } else {
                match raw.parse::<i64>() {
                    Ok(d) => d,
                    Err(_) => return text(400, "the body must be a whole number to add\n"),
                }
            };
            let result = store.lock().unwrap().incr(&key, delta);
            match result {
                Ok(n) => text(200, format!("{n}\n")),
                Err(msg) => text(409, format!("{msg}\n")),
            }
        }
        _ => text(404, "not found\n"),
    }
}

/// Reads and drops a chunked body, up to 64 MiB.
fn skip_chunked<R: BufRead>(reader: &mut R) -> io::Result<()> {
    let mut total = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
        total = total.saturating_add(size);
        if total > 64 * 1024 * 1024 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "chunked body too large"));
        }
        if size == 0 {
            // Trailers, then the empty line that ends the body.
            loop {
                let mut t = String::new();
                if reader.read_line(&mut t)? == 0 || t.trim().is_empty() {
                    return Ok(());
                }
            }
        }
        io::copy(&mut reader.by_ref().take(size as u64 + 2), &mut io::sink())?;
    }
}

pub fn serve(stream: TcpStream, store: &Mutex<Store>) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Ok(());
    }
    let mut parts = line.trim_end().splitn(3, ' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut content_length = 0usize;
    let mut bad_length = false;
    let mut chunked = false;
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h)? == 0 {
            // The client went away before the headers ended: do nothing with half a request.
            return Ok(());
        }
        if h.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = h.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                match value.trim().parse() {
                    Ok(n) => content_length = n,
                    Err(_) => bad_length = true,
                }
            } else if name.trim().eq_ignore_ascii_case("transfer-encoding") {
                chunked = true;
            }
        }
    }
    let response = if bad_length {
        text(400, "Content-Length must be a number\n")
    } else if chunked {
        // Refuse instead of guessing, so a chunked upload never stores an empty value. Read the chunks first, so
        // the client sees the answer instead of a reset connection.
        skip_chunked(&mut reader)?;
        text(411, "send the value with a Content-Length header; chunked uploads are not supported\n")
    } else if content_length > MAX_VALUE {
        // Read the body anyway, so the client sees the answer instead of a reset connection.
        io::copy(&mut reader.by_ref().take(content_length as u64), &mut io::sink())?;
        text(413, format!("values are at most {MAX_VALUE} bytes\n"))
    } else {
        let mut body = vec![0u8; content_length];
        reader.read_exact(&mut body)?;
        route(&method, &target, body, store)
    };
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        response.status,
        reason(response.status),
        response.content_type,
        response.body.len()
    );
    writer.write_all(head.as_bytes())?;
    writer.write_all(&response.body)?;
    writer.flush()
}

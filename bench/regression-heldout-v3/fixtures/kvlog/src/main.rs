mod http;
mod json;
mod store;

use std::net::TcpListener;
use std::path::PathBuf;
use std::process::exit;
use std::sync::{Arc, Mutex};
use std::thread;

fn usage() -> ! {
    eprintln!("usage: kvlog serve [--data DIR] [--host ADDRESS] [--port PORT]");
    exit(2);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("serve") {
        usage();
    }
    let mut data = PathBuf::from("kvdata");
    let mut host = "127.0.0.1".to_string();
    let mut port: u16 = 7070;
    let mut i = 1;
    while i < args.len() {
        let value = args.get(i + 1).cloned().unwrap_or_else(|| usage());
        match args[i].as_str() {
            "--data" => data = PathBuf::from(value),
            "--host" => host = value,
            "--port" => port = value.parse().unwrap_or_else(|_| usage()),
            _ => usage(),
        }
        i += 2;
    }
    let store = match store::Store::open(&data) {
        Ok(s) => s,
        Err(store::OpenError::Locked) => {
            eprintln!("kvlog: {} is in use by another kvlog", data.display());
            exit(3);
        }
        Err(store::OpenError::Io(e)) => {
            eprintln!("kvlog: cannot open {}: {e}", data.display());
            exit(1);
        }
    };
    let listener = TcpListener::bind((host.as_str(), port)).unwrap_or_else(|e| {
        eprintln!("kvlog: cannot listen on {host}:{port}: {e}");
        exit(1);
    });
    eprintln!("kvlog: serving {} on http://{host}:{port}/ ({} keys)", data.display(), store.len());
    let store = Arc::new(Mutex::new(store));
    for conn in listener.incoming() {
        let Ok(stream) = conn else { continue };
        let store = Arc::clone(&store);
        thread::spawn(move || {
            let _ = http::serve(stream, &store);
        });
    }
}

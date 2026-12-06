mod tar;

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::exit;
use std::time::{Duration, UNIX_EPOCH};

use tar::{Entry, Kind, ReadError};

const USAGE: &str = "usage:
  tarpack create <archive.tar> <path>... [--mtime <unix seconds>]
  tarpack list <archive.tar> [-v]
  tarpack extract <archive.tar> [-C <folder>]";

fn fail(code: i32, msg: impl AsRef<str>) -> ! {
    eprintln!("tarpack: {}", msg.as_ref());
    exit(code);
}

fn usage() -> ! {
    eprintln!("{USAGE}");
    exit(2);
}

/// An entry to archive, with the file it comes from.
struct Source {
    entry: Entry,
    from: PathBuf,
}

fn mtime_of(meta: &fs::Metadata) -> i64 {
    meta.mtime()
}

/// Adds `path` (and everything under it) to `out`, in byte order of the names.
fn collect(path: &Path, name: &str, mtime: Option<i64>, out: &mut Vec<Source>) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    let ft = meta.file_type();
    let mode = meta.mode() & 0o7777;
    let time = mtime.unwrap_or_else(|| mtime_of(&meta));
    if ft.is_symlink() {
        let target = fs::read_link(path)?;
        let link = target.to_str().ok_or_else(|| io::Error::other(format!("{}: link target is not UTF-8", path.display())))?.to_string();
        out.push(Source { entry: Entry { path: name.to_string(), kind: Kind::Symlink, mode, size: 0, mtime: time, link }, from: path.to_path_buf() });
    } else if ft.is_dir() {
        out.push(Source { entry: Entry { path: name.to_string(), kind: Kind::Dir, mode, size: 0, mtime: time, link: String::new() }, from: path.to_path_buf() });
        let mut names = Vec::new();
        for item in fs::read_dir(path)? {
            let item = item?;
            let child = item.file_name().into_string().map_err(|n| io::Error::other(format!("{}: name is not UTF-8", Path::new(&n).display())))?;
            names.push(child);
        }
        names.sort();
        for child in names {
            collect(&path.join(&child), &format!("{name}/{child}"), mtime, out)?;
        }
    } else if ft.is_file() {
        out.push(Source { entry: Entry { path: name.to_string(), kind: Kind::File, mode, size: meta.len(), mtime: time, link: String::new() }, from: path.to_path_buf() });
    } else {
        eprintln!("tarpack: skipping {}: not a file, folder, or symbolic link", path.display());
    }
    Ok(())
}

fn copy_file<W: Write>(src: &Path, size: u64, out: &mut W) -> io::Result<()> {
    let mut f = File::open(src)?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut left = size;
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = f.read(&mut buf[..want])?;
        if n == 0 {
            return Err(io::Error::other(format!("{} got shorter while it was being archived", src.display())));
        }
        out.write_all(&buf[..n])?;
        left -= n as u64;
    }
    Ok(())
}

fn create(archive: &str, paths: &[String], mtime: Option<i64>) {
    let mut sources = Vec::new();
    for p in paths {
        let name = p.trim_end_matches('/');
        let name = if name.is_empty() { "/" } else { name };
        if Path::new(name).components().any(|c| c == Component::ParentDir) {
            fail(2, format!("{p}: paths with .. cannot be archived"));
        }
        let stored = name.trim_start_matches('/');
        if stored.is_empty() {
            fail(2, "cannot archive /");
        }
        if let Err(e) = collect(Path::new(name), stored, mtime, &mut sources) {
            fail(1, format!("{p}: {e}"));
        }
    }
    // An archive written inside a folder being archived must not take in itself, under any of its names.
    if let Ok(meta) = fs::metadata(archive) {
        sources.retain(|s| {
            let same = fs::symlink_metadata(&s.from).is_ok_and(|m| m.is_file() && m.dev() == meta.dev() && m.ino() == meta.ino());
            if same {
                eprintln!("tarpack: skipping {}: it is the archive being written", s.from.display());
            }
            !same
        });
    }
    let file = File::create(archive).unwrap_or_else(|e| fail(1, format!("{archive}: {e}")));
    let mut out = BufWriter::new(file);
    let mut written = 0u64;
    let result: io::Result<()> = (|| {
        for s in &sources {
            let mut counter = CountingWriter { inner: &mut out, count: 0 };
            tar::write_header(&mut counter, &s.entry)?;
            if s.entry.kind == Kind::File {
                copy_file(&s.from, s.entry.size, &mut counter)?;
                counter.write_all(&vec![0u8; tar::padding(s.entry.size)])?;
            }
            written += counter.count;
        }
        tar::finish(&mut out, written)?;
        out.flush()
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(archive);
        fail(1, e.to_string());
    }
}

struct CountingWriter<'a, W: Write> {
    inner: &'a mut W,
    count: u64,
}

impl<W: Write> Write for CountingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.count += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn open_archive(archive: &str) -> tar::Reader<BufReader<File>> {
    let f = File::open(archive).unwrap_or_else(|e| fail(1, format!("{archive}: {e}")));
    tar::Reader::new(BufReader::new(f))
}

fn read_failed(e: ReadError) -> ! {
    match e {
        ReadError::Damaged(at) => fail(1, format!("the archive is damaged at byte {at}")),
        ReadError::Io(e) => fail(1, e.to_string()),
    }
}

/// 2026-12-02 15:04:05, in UTC.
fn utc(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn mode_string(kind: Kind, mode: u32) -> String {
    let t = match kind {
        Kind::Dir => 'd',
        Kind::Symlink => 'l',
        Kind::HardLink => 'h',
        _ => '-',
    };
    let mut s = String::from(t);
    for shift in [6, 3, 0] {
        let bits = (mode >> shift) & 7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    s
}

fn list(archive: &str, verbose: bool) {
    let mut r = open_archive(archive);
    let stdout = io::stdout();
    let mut out = stdout.lock();
    loop {
        let e = match r.next_entry() {
            Ok(Some(e)) => e,
            Ok(None) => break,
            Err(err) => read_failed(err),
        };
        let shown = if e.kind == Kind::Dir { format!("{}/", e.path) } else { e.path.clone() };
        let line = if verbose {
            let arrow = match e.kind {
                Kind::Symlink => format!(" -> {}", e.link),
                Kind::HardLink => format!(" link to {}", e.link),
                _ => String::new(),
            };
            format!("{} {:>10} {} {}{}", mode_string(e.kind, e.mode), e.size, utc(e.mtime), shown, arrow)
        } else {
            shown
        };
        if writeln!(out, "{line}").is_err() {
            exit(0);
        }
        if let Err(err) = r.skip_data(e.size) {
            read_failed(err);
        }
    }
}

/// A path from an archive as a plain relative path: "a/./b//" and "a/b" are the same, and "./" is "".
fn normalize(path: &str) -> String {
    path.split('/').filter(|c| !c.is_empty() && *c != ".").collect::<Vec<_>>().join("/")
}

/// True if `rel` stays inside the folder it is extracted to.
fn safe(rel: &str) -> bool {
    !rel.is_empty() && !rel.starts_with('/') && rel.split('/').all(|c| c != "..")
}

/// True if no folder on the way from `root` to `dest` is a symbolic link (one could lead outside).
fn no_links_on_the_way(root: &Path, rel: &str) -> bool {
    let mut at = root.to_path_buf();
    let parts: Vec<&str> = rel.split('/').filter(|c| !c.is_empty() && *c != ".").collect();
    for part in &parts[..parts.len().saturating_sub(1)] {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return false,
            _ => {}
        }
    }
    true
}

fn set_mtime(path: &Path, mtime: i64) -> io::Result<()> {
    let at = if mtime >= 0 { UNIX_EPOCH + Duration::from_secs(mtime as u64) } else { UNIX_EPOCH - Duration::from_secs(mtime.unsigned_abs()) };
    File::open(path)?.set_modified(at)
}

/// Makes way for an entry at `dest` by removing what an earlier entry left there: a file, a link, or an empty
/// folder, whose queued mode and time are then dropped too. A folder that is not empty stays, and the entry fails.
fn make_way(dest: &Path, dirs: &mut Vec<(PathBuf, u32, i64)>) -> io::Result<()> {
    match fs::symlink_metadata(dest) {
        Ok(m) if m.is_dir() => {
            fs::remove_dir(dest)?;
            dirs.retain(|(path, _, _)| path != dest);
        }
        Ok(_) => fs::remove_file(dest)?,
        Err(_) => {}
    }
    Ok(())
}

fn extract(archive: &str, dir: &str) {
    let root = PathBuf::from(dir);
    fs::create_dir_all(&root).unwrap_or_else(|e| fail(1, format!("{dir}: {e}")));
    let mut r = open_archive(archive);
    let mut refused = 0;
    let mut dirs: Vec<(PathBuf, u32, i64)> = Vec::new();
    loop {
        let e = match r.next_entry() {
            Ok(Some(e)) => e,
            Ok(None) => break,
            Err(err) => read_failed(err),
        };
        let rel = normalize(&e.path);
        if rel.is_empty() && e.kind == Kind::Dir {
            // "./" is the target folder itself, as in archives made with tar -C folder . Its mode and time are
            // set at the end, as for any folder.
            dirs.push((root.clone(), e.mode, e.mtime));
            continue;
        }
        if e.path.starts_with('/') || !safe(&rel) || !no_links_on_the_way(&root, &rel) {
            eprintln!("tarpack: refusing {}: it would land outside {dir}", e.path);
            refused += 1;
            if let Err(err) = r.skip_data(e.size) {
                read_failed(err);
            }
            continue;
        }
        let dest = root.join(&rel);
        // A folder entry over a symbolic link would change the folder the link points to, and a hard link
        // through one would bring in a file from outside.
        let lands_on_link = e.kind == Kind::Dir && fs::symlink_metadata(&dest).is_ok_and(|m| m.file_type().is_symlink());
        let link_target = normalize(&e.link);
        let links_outside = e.kind == Kind::HardLink && (e.link.starts_with('/') || !safe(&link_target) || !no_links_on_the_way(&root, &link_target));
        if lands_on_link || links_outside {
            eprintln!("tarpack: refusing {}: it would reach outside {dir}", e.path);
            refused += 1;
            if let Err(err) = r.skip_data(e.size) {
                read_failed(err);
            }
            continue;
        }
        if e.kind == Kind::HardLink && link_target == rel {
            // A hard link to itself: GNU tar stores a file named twice this way, and the file is already here.
            continue;
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).unwrap_or_else(|err| fail(1, format!("{}: {err}", parent.display())));
        }
        let result: io::Result<()> = (|| {
            match e.kind {
                Kind::Dir => {
                    // A file the archive put here earlier gives way to the folder, as in GNU tar.
                    if fs::symlink_metadata(&dest).is_ok_and(|m| !m.is_dir()) {
                        fs::remove_file(&dest)?;
                    }
                    fs::create_dir_all(&dest)?;
                    // Writable while its contents go in; its own mode and time are set at the end.
                    fs::set_permissions(&dest, Permissions::from_mode(e.mode | 0o700))?;
                    dirs.push((dest.clone(), e.mode, e.mtime));
                }
                Kind::File => {
                    make_way(&dest, &mut dirs)?;
                    let mut f = OpenOptions::new().write(true).create_new(true).open(&dest)?;
                    r.copy_data(e.size, &mut f).map_err(|err| match err {
                        ReadError::Io(io) => io,
                        ReadError::Damaged(at) => io::Error::other(format!("the archive is damaged at byte {at}")),
                    })?;
                    drop(f);
                    set_mtime(&dest, e.mtime)?;
                    fs::set_permissions(&dest, Permissions::from_mode(e.mode))?;
                }
                Kind::Symlink => {
                    make_way(&dest, &mut dirs)?;
                    std::os::unix::fs::symlink(&e.link, &dest)?;
                }
                Kind::HardLink => {
                    make_way(&dest, &mut dirs)?;
                    fs::hard_link(root.join(&link_target), &dest)?;
                }
                Kind::Other(t) => {
                    eprintln!("tarpack: skipping {}: entries of type {} are not supported", e.path, t as char);
                    r.skip_data(e.size).map_err(|_| io::Error::other("the archive is damaged"))?;
                }
            }
            Ok(())
        })();
        if let Err(err) = result {
            fail(1, format!("{}: {err}", e.path));
        }
    }
    // Folder modes and times last, deepest first, so writing their contents does not change them and a
    // parent whose mode shuts others out is set only after everything inside it. A folder listed more than
    // once ends up as its last entry says, as with other tools.
    let mut seen = HashSet::new();
    dirs.reverse();
    dirs.retain(|(path, _, _)| seen.insert(path.clone()));
    dirs.sort_by_key(|(path, _, _)| path.components().count());
    let mut unset = 0;
    for (path, mode, mtime) in dirs.iter().rev() {
        let done = set_mtime(path, *mtime).and_then(|()| fs::set_permissions(path, Permissions::from_mode(*mode)));
        if let Err(err) = done {
            eprintln!("tarpack: {}: {err}", path.display());
            unset += 1;
        }
    }
    if unset > 0 {
        fail(1, format!("could not set the mode or time of {unset} folder{}", if unset == 1 { "" } else { "s" }));
    }
    if refused > 0 {
        fail(2, format!("refused {refused} entr{} that would land outside {dir}", if refused == 1 { "y" } else { "ies" }));
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first() else { usage() };
    match cmd.as_str() {
        "create" => {
            let mut mtime = None;
            let mut rest = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--mtime" {
                    let v = args.get(i + 1).unwrap_or_else(|| usage());
                    mtime = Some(v.parse::<u64>().ok().and_then(|n| i64::try_from(n).ok()).unwrap_or_else(|| fail(2, "--mtime takes seconds since 1970")));
                    i += 2;
                } else {
                    rest.push(args[i].clone());
                    i += 1;
                }
            }
            if rest.len() < 2 {
                usage();
            }
            create(&rest[0], &rest[1..], mtime);
        }
        "list" => match &args[1..] {
            [a] => list(a, false),
            [a, v] if v == "-v" => list(a, true),
            [v, a] if v == "-v" => list(a, true),
            _ => usage(),
        },
        "extract" => match &args[1..] {
            [a] => extract(a, "."),
            [a, c, d] if c == "-C" => extract(a, d),
            _ => usage(),
        },
        _ => usage(),
    }
}

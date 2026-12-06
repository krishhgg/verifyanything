//! The data: every key and value in memory, every change appended to `kvlog.dat`.
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const PUT: u8 = 1;
const DEL: u8 = 2;
const HEADER: usize = 13;
/// Compact on its own once at least this many records are stale and they outnumber the live keys.
pub const AUTO_COMPACT_MIN_STALE: u64 = 1000;

pub enum OpenError {
    Locked,
    Io(io::Error),
}

impl From<io::Error> for OpenError {
    fn from(e: io::Error) -> Self {
        OpenError::Io(e)
    }
}

pub struct Record {
    op: u8,
    key: String,
    value: String,
}

pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

/// crc32 (LE) | op | key length (LE u32) | value length (LE u32) | key | value
fn encode(op: u8, key: &str, value: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(9 + key.len() + value.len());
    body.push(op);
    body.extend_from_slice(&(key.len() as u32).to_le_bytes());
    body.extend_from_slice(&(value.len() as u32).to_le_bytes());
    body.extend_from_slice(key.as_bytes());
    body.extend_from_slice(value.as_bytes());
    let mut out = crc32(&body).to_le_bytes().to_vec();
    out.extend_from_slice(&body);
    out
}

/// The key and value lengths in the record header at the start of `buf`, which holds at least `HEADER` bytes.
fn lengths(buf: &[u8]) -> (usize, usize) {
    let klen = u32::from_le_bytes(buf[5..9].try_into().unwrap()) as usize;
    let vlen = u32::from_le_bytes(buf[9..13].try_into().unwrap()) as usize;
    (klen, vlen)
}

/// The record at the start of `buf` and its length, or None if it is cut short or damaged.
fn decode(buf: &[u8]) -> Option<(Record, usize)> {
    if buf.len() < HEADER {
        return None;
    }
    let crc = u32::from_le_bytes(buf[0..4].try_into().unwrap());
    let op = buf[4];
    let (klen, vlen) = lengths(buf);
    let total = HEADER.checked_add(klen)?.checked_add(vlen)?;
    if buf.len() < total || crc32(&buf[4..total]) != crc || (op != PUT && op != DEL) {
        return None;
    }
    let key = String::from_utf8(buf[HEADER..HEADER + klen].to_vec()).ok()?;
    let value = String::from_utf8(buf[HEADER + klen..total].to_vec()).ok()?;
    Some((Record { op, key, value }, total))
}

const MAX_KEY: usize = 512;
const MAX_VALUE: usize = 8 * 1024 * 1024;
/// The largest record kvlog writes: a header, a 512-byte key, and an 8 MiB value.
const MAX_RECORD: usize = HEADER + MAX_KEY + MAX_VALUE;

/// The length a record header at the start of `buf` claims, if it is a header kvlog could have written: a known
/// operation and lengths within kvlog's limits.
fn claimed_len(buf: &[u8]) -> Option<usize> {
    if buf.len() < HEADER || (buf[4] != PUT && buf[4] != DEL) {
        return None;
    }
    let (klen, vlen) = lengths(buf);
    (klen <= MAX_KEY && vlen <= MAX_VALUE).then_some(HEADER + klen + vlen)
}

/// Whether `buf` is one or more whole records running to the end of the log, the last perhaps cut short: what
/// writes made after a damaged record look like.
fn later_writes(buf: &[u8]) -> bool {
    let mut at = 0;
    while let Some((_, used)) = decode(&buf[at..]) {
        at += used;
    }
    at > 0 && (at == buf.len() || claimed_len(&buf[at..]).is_some_and(|len| len > buf.len() - at))
}

/// Whether the damaged bytes at the end of the log are one record cut short. A cut-short write is the last thing
/// in the file: a header kvlog could have written, claiming at least the bytes that are left, with no later
/// writes after it. Anything else is damage in the middle, even when a damaged length field makes it look like
/// the tail. Record-shaped bytes inside the cut-short value are not later writes: they do not run on to the end
/// of the log as later writes do.
fn reaches_end(rest: &[u8]) -> bool {
    // Some filesystems leave a run of zero bytes where a write was cut short by a power loss.
    if rest.len() < HEADER || rest.iter().all(|&b| b == 0) {
        return true;
    }
    if rest.len() > MAX_RECORD || claimed_len(rest).is_none_or(|len| len < rest.len()) {
        return false;
    }
    !(1..rest.len()).any(|at| later_writes(&rest[at..]))
}

/// Replays one record from the log into the map.
fn apply(map: &mut BTreeMap<String, String>, rec: Record) {
    match rec.op {
        PUT => {
            map.insert(rec.key, rec.value);
        }
        DEL => {
            map.remove(&rec.key);
        }
        _ => unreachable!("decode accepts only PUT and DEL"),
    }
}

pub struct Store {
    path: PathBuf,
    file: File,
    map: BTreeMap<String, String>,
    records: u64,
    log_bytes: u64,
    _lock: File,
}

impl Store {
    pub fn open(dir: &Path) -> Result<Store, OpenError> {
        fs::create_dir_all(dir)?;
        let lock = OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("LOCK"))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => return Err(OpenError::Locked),
            Err(fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        let path = dir.join("kvlog.dat");
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        let mut map = BTreeMap::new();
        let mut records = 0u64;
        let mut good = 0usize;
        while let Some((rec, used)) = decode(&bytes[good..]) {
            apply(&mut map, rec);
            records += 1;
            good += used;
        }
        if good < bytes.len() {
            if !reaches_end(&bytes[good..]) {
                // Damage in the middle is not a cut-short write: change nothing and let a person look.
                return Err(OpenError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("the log is damaged at byte {good}, before its last record; nothing was changed"),
                )));
            }
            // A write cut short by a crash or power loss: keep everything before it.
            eprintln!("kvlog: dropped {} damaged bytes at the end of the log", bytes.len() - good);
            let f = OpenOptions::new().write(true).open(&path)?;
            f.set_len(good as u64)?;
            f.sync_all()?;
        }
        let created = !path.exists();
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        if created {
            // Flush the folder too, so the new file itself survives a power cut.
            File::open(dir)?.sync_all()?;
        }
        Ok(Store { path, file, map, records, log_bytes: good as u64, _lock: lock })
    }

    fn append(&mut self, op: u8, key: &str, value: &str) -> io::Result<()> {
        let rec = encode(op, key, value);
        if let Err(e) = self.file.write_all(&rec).and_then(|()| self.file.sync_data()) {
            // A write that failed partway (a full disk, say) must not leave half a record for later ones to follow.
            let _ = self.file.set_len(self.log_bytes);
            return Err(e);
        }
        self.records += 1;
        self.log_bytes += rec.len() as u64;
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn stale(&self) -> u64 {
        self.records.saturating_sub(self.map.len() as u64)
    }

    pub fn log_bytes(&self) -> u64 {
        self.log_bytes
    }

    pub fn get(&self, key: &str) -> Option<String> {
        self.map.get(key).cloned()
    }

    pub fn put(&mut self, key: &str, value: &str) -> io::Result<()> {
        self.append(PUT, key, value)?;
        self.map.insert(key.to_string(), value.to_string());
        self.maybe_compact();
        Ok(())
    }

    pub fn delete(&mut self, key: &str) -> io::Result<()> {
        if self.map.contains_key(key) {
            self.append(DEL, key, "")?;
            self.map.remove(key);
            self.maybe_compact();
        }
        Ok(())
    }

    /// Adds `delta` to the integer stored at `key` (0 when missing) and returns the new value.
    pub fn incr(&mut self, key: &str, delta: i64) -> Result<i64, String> {
        let current = match self.map.get(key) {
            None => 0,
            Some(v) => v.trim().parse::<i64>().map_err(|_| format!("the value at {key} is not a whole number"))?,
        };
        let next = current.checked_add(delta).ok_or_else(|| "the counter would overflow".to_string())?;
        self.put(key, &next.to_string()).map_err(|e| e.to_string())?;
        Ok(next)
    }

    /// Keys that start with `prefix`, in byte order.
    pub fn keys(&self, prefix: &str) -> Vec<String> {
        self.map.range(prefix.to_string()..).take_while(|(k, _)| k.starts_with(prefix)).map(|(k, _)| k.clone()).collect()
    }

    pub fn entries(&self) -> impl Iterator<Item = (&String, &String)> {
        self.map.iter()
    }

    /// The write that called this is already in the log, so a compaction that fails changes nothing for
    /// it: the log just stays longer until a later one works.
    fn maybe_compact(&mut self) {
        let stale = self.stale();
        if stale >= AUTO_COMPACT_MIN_STALE && stale > self.map.len() as u64 {
            if let Err(e) = self.compact() {
                eprintln!("kvlog: automatic compaction failed, the log stays as it is: {e}");
            }
        }
    }

    /// Rewrites the log with only the live keys, then swaps it in.
    pub fn compact(&mut self) -> io::Result<()> {
        let tmp = self.path.with_extension("dat.compact");
        let mut out = File::create(&tmp)?;
        let mut bytes = 0u64;
        for (k, v) in &self.map {
            let rec = encode(PUT, k, v);
            out.write_all(&rec)?;
            bytes += rec.len() as u64;
        }
        out.sync_all()?;
        drop(out);
        // Opened before the swap, so the store never goes on appending to a file that is no longer the log.
        let file = OpenOptions::new().append(true).open(&tmp)?;
        fs::rename(&tmp, &self.path)?;
        self.file = file;
        self.records = self.map.len() as u64;
        self.log_bytes = bytes;
        if let Some(dir) = self.path.parent() {
            File::open(dir)?.sync_all()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kvlog-test-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn put_get_delete() {
        let dir = temp_dir("basic");
        let mut s = Store::open(&dir).ok().unwrap();
        s.put("a", "1").unwrap();
        s.put("b", "2").unwrap();
        assert_eq!(s.get("a").as_deref(), Some("1"));
        s.delete("a").unwrap();
        assert_eq!(s.get("a"), None);
        assert_eq!(s.keys(""), vec!["b".to_string()]);
        drop(s);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn data_survives_reopening() {
        let dir = temp_dir("reopen");
        {
            let mut s = Store::open(&dir).ok().unwrap();
            s.put("x", "hello").unwrap();
            s.put("y", "world").unwrap();
        }
        let s = Store::open(&dir).ok().unwrap();
        assert_eq!(s.get("x").as_deref(), Some("hello"));
        assert_eq!(s.get("y").as_deref(), Some("world"));
        drop(s);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn incr_counts() {
        let dir = temp_dir("incr");
        let mut s = Store::open(&dir).ok().unwrap();
        assert_eq!(s.incr("n", 1), Ok(1));
        assert_eq!(s.incr("n", 1), Ok(2));
        drop(s);
        fs::remove_dir_all(&dir).unwrap();
    }
}

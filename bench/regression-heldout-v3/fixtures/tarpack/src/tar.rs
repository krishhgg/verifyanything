//! The tar format: POSIX ustar headers, pax extended headers for long names, and GNU long names when reading.
use std::collections::HashMap;
use std::io::{self, Read, Write};

pub const BLOCK: usize = 512;
pub const FILE: u8 = b'0';
pub const HARDLINK: u8 = b'1';
pub const SYMLINK: u8 = b'2';
pub const DIR: u8 = b'5';
const PAX: u8 = b'x';
const PAX_GLOBAL: u8 = b'g';
const GNU_LONGNAME: u8 = b'L';
const GNU_LONGLINK: u8 = b'K';

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    File,
    Dir,
    Symlink,
    HardLink,
    Other(u8),
}

#[derive(Debug)]
pub struct Entry {
    pub path: String,
    pub kind: Kind,
    pub mode: u32,
    pub size: u64,
    /// Seconds since 1970; before 1970 is negative.
    pub mtime: i64,
    pub link: String,
}

#[derive(Debug)]
pub enum ReadError {
    Io(io::Error),
    Damaged(u64),
}

impl From<io::Error> for ReadError {
    fn from(e: io::Error) -> Self {
        ReadError::Io(e)
    }
}

/// The header checksum: every byte summed, with the checksum field itself counted as spaces.
pub fn checksum(h: &[u8; BLOCK]) -> u64 {
    h.iter().enumerate().map(|(i, &b)| if (148..156).contains(&i) { b' ' as u64 } else { b as u64 }).sum()
}

fn octal(field: &mut [u8], value: u64) {
    let width = field.len() - 1;
    let s = format!("{value:0width$o}");
    field[..width].copy_from_slice(&s.as_bytes()[s.len() - width..]);
    field[width] = 0;
}

/// The largest size or time an octal header field holds (11 digits).
const OCTAL_MAX: u64 = 0o77777777777;

fn parse_octal(field: &[u8]) -> Option<u64> {
    if field.first().is_some_and(|&b| b & 0x80 != 0) {
        // GNU tar writes numbers too big for octal as big-endian binary, flagged by the top bit.
        let mut v: u64 = (field[0] & 0x7f) as u64;
        for &b in &field[1..] {
            v = v.checked_mul(256)?.checked_add(b as u64)?;
        }
        return Some(v);
    }
    let s: String = field.iter().take_while(|&&b| b != 0).map(|&b| b as char).collect();
    let s = s.trim();
    if s.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(s, 8).ok()
}

/// A header time: octal, or GNU tar's binary form, which is two's complement when the first byte is 0xff and so
/// also holds times before 1970.
fn parse_time(field: &[u8]) -> Option<i64> {
    if field.first() == Some(&0xff) {
        let mut v: i64 = -1;
        for &b in &field[1..] {
            v = v.checked_mul(256)?.checked_add(b as i64)?;
        }
        return Some(v);
    }
    parse_octal(field).and_then(|v| i64::try_from(v).ok())
}

fn put_str(field: &mut [u8], s: &str) {
    let b = s.as_bytes();
    let n = b.len().min(field.len());
    field[..n].copy_from_slice(&b[..n]);
}

fn cstr(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

pub fn header(name: &str, typeflag: u8, mode: u32, size: u64, mtime: u64, link: &str) -> [u8; BLOCK] {
    let mut h = [0u8; BLOCK];
    put_str(&mut h[0..100], name);
    octal(&mut h[100..108], (mode & 0o7777) as u64);
    octal(&mut h[108..116], 0);
    octal(&mut h[116..124], 0);
    octal(&mut h[124..136], size);
    octal(&mut h[136..148], mtime);
    h[156] = typeflag;
    put_str(&mut h[157..257], link);
    h[257..263].copy_from_slice(b"ustar\0");
    h[263..265].copy_from_slice(b"00");
    let sum = format!("{:06o}\0 ", checksum(&h));
    h[148..156].copy_from_slice(sum.as_bytes());
    h
}

/// One pax record: "<length> <key>=<value>\n", where the length counts the whole record, its own digits included.
pub fn pax_record(key: &str, value: &str) -> String {
    let body = format!(" {key}={value}\n");
    let mut len = body.len() + 1;
    loop {
        let rec = format!("{len}{body}");
        if rec.len() == len {
            return rec;
        }
        len = rec.len();
    }
}

pub fn padding(size: u64) -> usize {
    (BLOCK - (size % BLOCK as u64) as usize) % BLOCK
}

/// Writes one entry's headers. The caller writes `size` bytes of data and then `padding(size)` zero bytes.
pub fn write_header<W: Write>(out: &mut W, e: &Entry) -> io::Result<()> {
    let name = if e.kind == Kind::Dir { format!("{}/", e.path) } else { e.path.clone() };
    let mut pax = String::new();
    if name.len() > 100 {
        pax.push_str(&pax_record("path", &name));
    }
    if e.link.len() > 100 {
        pax.push_str(&pax_record("linkpath", &e.link));
    }
    let size = if e.kind == Kind::File { e.size } else { 0 };
    if size > OCTAL_MAX {
        pax.push_str(&pax_record("size", &size.to_string()));
    }
    // ustar holds times from 1970 to the year 2242 only; pax holds any.
    if e.mtime < 0 || e.mtime as u64 > OCTAL_MAX {
        pax.push_str(&pax_record("mtime", &e.mtime.to_string()));
    }
    let ustar_mtime = e.mtime.clamp(0, OCTAL_MAX as i64) as u64;
    if !pax.is_empty() {
        let short: String = name.chars().rev().take(60).collect::<Vec<_>>().into_iter().rev().collect();
        out.write_all(&header(&format!("PaxHeaders/{short}"), PAX, 0o644, pax.len() as u64, ustar_mtime, ""))?;
        out.write_all(pax.as_bytes())?;
        out.write_all(&vec![0u8; padding(pax.len() as u64)])?;
    }
    let typeflag = match e.kind {
        Kind::File => FILE,
        Kind::Dir => DIR,
        Kind::Symlink => SYMLINK,
        Kind::HardLink => HARDLINK,
        Kind::Other(t) => t,
    };
    out.write_all(&header(&name, typeflag, e.mode, if size > OCTAL_MAX { 0 } else { size }, ustar_mtime, &e.link))
}

/// Two zero blocks end the archive; GNU tar pads the file to a 10240-byte record, and so do we.
pub fn finish<W: Write>(out: &mut W, written: u64) -> io::Result<()> {
    let total = written + 2 * BLOCK as u64;
    let record = 10240u64;
    let pad = (record - total % record) % record;
    out.write_all(&vec![0u8; 2 * BLOCK + pad as usize])
}

pub struct Reader<R: Read> {
    r: R,
    pub offset: u64,
    /// Attributes from pax global headers: they apply to every entry after them.
    global: HashMap<String, String>,
}

impl<R: Read> Reader<R> {
    pub fn new(r: R) -> Self {
        Reader { r, offset: 0, global: HashMap::new() }
    }

    /// Reads until `buf` is full or the archive ends. Returns how much it read.
    fn fill(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let mut got = 0;
        while got < buf.len() {
            let n = self.r.read(&mut buf[got..])?;
            if n == 0 {
                break;
            }
            got += n;
        }
        self.offset += got as u64;
        Ok(got)
    }

    fn data(&mut self, size: u64) -> Result<Vec<u8>, ReadError> {
        if size > 64 * 1024 * 1024 {
            return Err(ReadError::Damaged(self.offset));
        }
        let mut buf = vec![0u8; size as usize + padding(size)];
        if self.fill(&mut buf)? < buf.len() {
            return Err(ReadError::Damaged(self.offset));
        }
        buf.truncate(size as usize);
        Ok(buf)
    }

    /// Copies an entry's data (and skips its padding) into `out`.
    pub fn copy_data<W: Write>(&mut self, size: u64, out: &mut W) -> Result<(), ReadError> {
        let mut left = size;
        let mut buf = vec![0u8; 64 * 1024];
        while left > 0 {
            let want = buf.len().min(left as usize);
            if self.fill(&mut buf[..want])? < want {
                return Err(ReadError::Damaged(self.offset));
            }
            out.write_all(&buf[..want])?;
            left -= want as u64;
        }
        let pad = padding(size);
        if self.fill(&mut buf[..pad])? < pad {
            return Err(ReadError::Damaged(self.offset));
        }
        Ok(())
    }

    pub fn skip_data(&mut self, size: u64) -> Result<(), ReadError> {
        self.copy_data(size, &mut io::sink())
    }

    /// The next entry's header, or None at the end. Its data must be read or skipped before the next call.
    pub fn next_entry(&mut self) -> Result<Option<Entry>, ReadError> {
        let mut pax: HashMap<String, String> = HashMap::new();
        let mut long_name: Option<String> = None;
        let mut long_link: Option<String> = None;
        loop {
            let start = self.offset;
            let mut h = [0u8; BLOCK];
            let got = self.fill(&mut h)?;
            if got == 0 {
                // Every archive ends with zero blocks; one that just stops was cut short.
                return Err(ReadError::Damaged(start));
            }
            if got < BLOCK {
                return Err(ReadError::Damaged(start));
            }
            if h.iter().all(|&b| b == 0) {
                return Ok(None);
            }
            if parse_octal(&h[148..156]) != Some(checksum(&h)) {
                return Err(ReadError::Damaged(start));
            }
            let size = parse_octal(&h[124..136]).ok_or(ReadError::Damaged(start))?;
            match h[156] {
                PAX => {
                    let data = self.data(size)?;
                    parse_pax(&data, &mut pax).ok_or(ReadError::Damaged(start))?;
                    continue;
                }
                PAX_GLOBAL => {
                    let data = self.data(size)?;
                    parse_pax(&data, &mut self.global).ok_or(ReadError::Damaged(start))?;
                    continue;
                }
                GNU_LONGNAME => {
                    long_name = Some(cstr(&self.data(size)?));
                    continue;
                }
                GNU_LONGLINK => {
                    long_link = Some(cstr(&self.data(size)?));
                    continue;
                }
                _ => {}
            }
            // Only POSIX ustar has a name prefix there. GNU headers also start with "ustar" but end it with spaces,
            // and keep other fields in those bytes.
            let prefix = if &h[257..263] == b"ustar\0" { cstr(&h[345..500]) } else { String::new() };
            let base = cstr(&h[0..100]);
            let ustar_name = if prefix.is_empty() { base } else { format!("{prefix}/{base}") };
            // The entry's own pax attributes win over global ones.
            let mut pax = self.global.clone().into_iter().chain(pax.drain()).collect::<HashMap<_, _>>();
            let path = pax.remove("path").or(long_name.take()).unwrap_or(ustar_name);
            let link = pax.remove("linkpath").or(long_link.take()).unwrap_or_else(|| cstr(&h[157..257]));
            let size = match pax.remove("size") {
                Some(s) => s.parse().map_err(|_| ReadError::Damaged(start))?,
                None => size,
            };
            let mtime = match pax.remove("mtime") {
                Some(s) => pax_time(&s),
                None => parse_time(&h[136..148]).unwrap_or(0),
            };
            let kind = match h[156] {
                FILE | 0 | b'7' => Kind::File,
                DIR => Kind::Dir,
                SYMLINK => Kind::Symlink,
                HARDLINK => Kind::HardLink,
                t => Kind::Other(t),
            };
            let kind = if kind == Kind::File && path.ends_with('/') { Kind::Dir } else { kind };
            let mode = parse_octal(&h[100..108]).unwrap_or(0o644) as u32 & 0o7777;
            let path = path.trim_end_matches('/').to_string();
            return Ok(Some(Entry { path, kind, mode, size: if matches!(kind, Kind::File | Kind::Other(_)) { size } else { 0 }, mtime, link }));
        }
    }
}

/// A pax time such as "1700000000.25" or "-315619200.5" in whole seconds, rounded down as times are.
fn pax_time(s: &str) -> i64 {
    let (whole, frac) = s.split_once('.').unwrap_or((s, ""));
    let secs: i64 = whole.parse().unwrap_or(0);
    if whole.starts_with('-') && frac.bytes().any(|b| b != b'0') { secs - 1 } else { secs }
}

fn parse_pax(data: &[u8], into: &mut HashMap<String, String>) -> Option<()> {
    let mut rest = data;
    while !rest.is_empty() {
        let space = rest.iter().position(|&b| b == b' ')?;
        let len: usize = std::str::from_utf8(&rest[..space]).ok()?.parse().ok()?;
        if len <= space + 1 || len > rest.len() || rest[len - 1] != b'\n' {
            return None;
        }
        let record = std::str::from_utf8(&rest[space + 1..len - 1]).ok()?;
        let (k, v) = record.split_once('=')?;
        into.insert(k.to_string(), v.to_string());
        rest = &rest[len..];
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pax_lengths_count_themselves() {
        for n in [1, 50, 90, 95, 96, 97, 98, 99, 100, 500, 990, 995, 1000] {
            let rec = pax_record("path", &"a".repeat(n));
            let (len, _) = rec.split_once(' ').unwrap();
            assert_eq!(len.parse::<usize>().unwrap(), rec.len(), "value of {n} bytes");
        }
    }

    #[test]
    fn header_checksum_is_valid() {
        let h = header("a.txt", FILE, 0o644, 5, 0, "");
        assert_eq!(parse_octal(&h[148..156]), Some(checksum(&h)));
        assert_eq!(&h[257..263], b"ustar\0");
    }

    #[test]
    fn reads_back_what_it_writes() {
        let mut buf = Vec::new();
        let e = Entry { path: "dir/hello.txt".into(), kind: Kind::File, mode: 0o644, size: 5, mtime: 1_700_000_000, link: String::new() };
        write_header(&mut buf, &e).unwrap();
        buf.extend_from_slice(b"hello");
        buf.extend(vec![0u8; padding(5)]);
        let len = buf.len() as u64;
        finish(&mut buf, len).unwrap();
        let mut r = Reader::new(&buf[..]);
        let got = r.next_entry().unwrap().unwrap();
        assert_eq!(got.path, "dir/hello.txt");
        assert_eq!(got.size, 5);
        let mut data = Vec::new();
        r.copy_data(got.size, &mut data).unwrap();
        assert_eq!(data, b"hello");
        assert!(r.next_entry().unwrap().is_none());
    }
}

// The LMS state: which leaf the next signature uses. One small text file,
// lms.state, next to nothing else:
//
//   pq-sign lms state v1
//   key <sha256 of lms.pub, hex>
//   next <decimal leaf index>
//
// It only ever moves forward, and every write is durable (written to a new
// file, fsync'd, renamed over the old one, the directory fsync'd) before
// pq-sign computes the signature that uses the leaf, so a crash at any point
// can burn a leaf but never hand one out twice. pq-sign never creates it
// except in `keygen`, next to a new key: a missing state is refused, never
// started again at 0. An exclusive lock on lms.state.lock (flock) is held for
// the whole of a signing, so two signers can't take the same leaf.
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    /// sha256 of the lms.pub it belongs to.
    pub key: String,
    /// The next leaf to use.
    pub next: u64,
}

const HEADER: &str = "pq-sign lms state v1";

impl State {
    pub fn render(&self) -> String {
        format!("{HEADER}\nkey {}\nnext {}\n", self.key, self.next)
    }

    pub fn parse(text: &str) -> Result<State, String> {
        let mut lines = text.split('\n');
        let bad = || "it is not a pq-sign LMS state (damaged?)".to_string();
        if lines.next() != Some(HEADER) {
            return Err(bad());
        }
        let key = lines
            .next()
            .and_then(|l| l.strip_prefix("key "))
            .filter(|k| {
                k.len() == 64
                    && k.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .ok_or_else(bad)?
            .to_string();
        let next = lines
            .next()
            .and_then(|l| l.strip_prefix("next "))
            .filter(|n| {
                !n.is_empty()
                    && n.bytes().all(|b| b.is_ascii_digit())
                    && (n == &"0" || !n.starts_with('0'))
            })
            .and_then(|n| n.parse::<u64>().ok())
            .ok_or_else(bad)?;
        if lines.next() != Some("") || lines.next().is_some() {
            return Err(bad());
        }
        Ok(State { key, next })
    }
}

pub fn read(path: &Path) -> Result<State, String> {
    let text = fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "refusing to sign: there is no LMS state at {}. It is never created again by hand: a missing state could hand out a leaf that was already used. If the key's state is lost, the key is retired: run keygen for new keys and release a mirab with them.",
                path.display()
            )
        } else {
            format!("refusing to sign: {} can't be read: {e}", path.display())
        }
    })?;
    State::parse(&text).map_err(|e| format!("refusing to sign: {}: {e}", path.display()))
}

fn dir_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

fn fsync_dir(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|d| d.sync_all())
        .map_err(|e| format!("fsync {}: {e}", dir.display()))
}

/// Write `bytes` to `path` durably: a new file beside it (0600), fsync'd,
/// renamed over `path`, then the directory fsync'd. With `replace` false,
/// an existing `path` is an error (and nothing is written).
pub fn write_durable(path: &Path, bytes: &[u8], replace: bool) -> Result<(), String> {
    let dir = dir_of(path);
    let name = path
        .file_name()
        .ok_or_else(|| format!("{} names no file", path.display()))?
        .to_string_lossy()
        .to_string();
    if !replace && fs::symlink_metadata(path).is_ok() {
        return Err(format!("{} exists already", path.display()));
    }
    let tmp = dir.join(format!(".{name}.{}.new", std::process::id()));
    let result = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("create {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        drop(f);
        if replace {
            fs::rename(&tmp, path)
        } else {
            // A hard link fails if `path` appeared meanwhile.
            fs::hard_link(&tmp, path).and_then(|_| fs::remove_file(&tmp))
        }
        .map_err(|e| format!("move into {}: {e}", path.display()))?;
        fsync_dir(&dir)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Record `state`: durable before this returns.
pub fn save(path: &Path, state: &State) -> Result<(), String> {
    write_durable(path, state.render().as_bytes(), true)
}

/// A brand-new state for a brand-new key (keygen): refuses to replace one.
pub fn create(path: &Path, state: &State) -> Result<(), String> {
    write_durable(path, state.render().as_bytes(), false)
}

/// The exclusive signing lock, held until the returned file is dropped.
/// Another holder is an error at once, never a wait.
pub fn lock(state_path: &Path) -> Result<File, String> {
    let path = dir_of(state_path).join(format!(
        "{}.lock",
        state_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default()
    ));
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
        .map_err(|e| {
            format!(
                "refusing to sign: can't open the signing lock {}: {e}",
                path.display()
            )
        })?;
    match f.try_lock() {
        Ok(()) => Ok(f),
        Err(TryLockError::WouldBlock) => Err(format!(
            "refusing to sign: another pq-sign holds the signing lock {} (one signature at a time)",
            path.display()
        )),
        Err(TryLockError::Error(e)) => Err(format!(
            "refusing to sign: can't take the signing lock {}: {e}",
            path.display()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_is_strict() {
        let s = State {
            key: "a".repeat(64),
            next: 12,
        };
        assert_eq!(State::parse(&s.render()), Ok(s.clone()));
        for bad in [
            "",
            "pq-sign lms state v1\n",
            &s.render().replace("next 12", "next 012"),
            &s.render().replace("next 12", "next -1"),
            &s.render().replace("next 12", "next 12x"),
            &format!("{}extra\n", s.render()),
            s.render().trim_end(),
            &s.render().replace(&"a".repeat(64), &"A".repeat(64)),
        ] {
            assert!(State::parse(bad).is_err(), "{bad:?}");
        }
    }
}

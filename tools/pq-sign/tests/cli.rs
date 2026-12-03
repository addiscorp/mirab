// pq-sign as the signer runs it: keygen, sign, verify, and every refusal
// that keeps an LMS leaf from being used twice. Small trees (H5, 32 leaves)
// keep it fast; the code paths are the H20 ones.
use std::fs::{self, File, OpenOptions};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_pq-sign");

struct Signer {
    root: PathBuf,
}

static N: AtomicUsize = AtomicUsize::new(0);

impl Signer {
    /// A fresh signer dir with an H5 test key.
    fn new() -> Signer {
        let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
            "pq-sign-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        if root.exists() {
            fs::remove_dir_all(&root).unwrap();
        }
        fs::create_dir_all(&root).unwrap();
        let s = Signer { root };
        let out = s.run(&["keygen", "--test-lms-height", "5"]);
        assert!(out.status.success(), "{}", stderr(&out));
        s
    }
    fn keys(&self) -> PathBuf {
        self.root.join("keys")
    }
    fn state(&self) -> PathBuf {
        self.root.join("state/lms.state")
    }
    fn run(&self, args: &[&str]) -> Output {
        Command::new(BIN)
            .args(args)
            .arg("--key-dir")
            .arg(self.keys())
            .arg("--state")
            .arg(self.state())
            .output()
            .unwrap()
    }
    /// A manifest in its own dir under the signer root.
    fn manifest(&self, name: &str, body: &str) -> PathBuf {
        let d = self.root.join(name);
        fs::create_dir_all(&d).unwrap();
        let p = d.join("manifest.json");
        fs::write(&p, body).unwrap();
        p
    }
    fn sign(&self, m: &Path, extra: &[&str]) -> Output {
        let mut a = vec!["sign", m.to_str().unwrap()];
        a.extend_from_slice(extra);
        self.run(&a)
    }
    fn next(&self) -> u64 {
        let t = fs::read_to_string(self.state()).unwrap();
        t.lines()
            .find_map(|l| l.strip_prefix("next "))
            .unwrap()
            .parse()
            .unwrap()
    }
    fn set_next(&self, n: u64) {
        let t = fs::read_to_string(self.state()).unwrap();
        let line = t
            .lines()
            .find(|l| l.starts_with("next "))
            .unwrap()
            .to_string();
        fs::write(self.state(), t.replace(&line, &format!("next {n}"))).unwrap();
    }
}

impl Drop for Signer {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}
fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
}
fn sig(m: &Path, ext: &str) -> PathBuf {
    m.with_file_name(format!("manifest.json.{ext}"))
}

#[test]
fn keygen_writes_owner_only_keys_and_prints_only_public_keys() {
    let s = Signer::new();
    for f in ["lms.key", "lms.pub", "mldsa87.key", "mldsa87.pub"] {
        let m = fs::metadata(s.keys().join(f)).unwrap().permissions().mode() & 0o777;
        assert_eq!(m, 0o600, "{f}");
    }
    assert_eq!(
        fs::metadata(s.keys()).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(s.next(), 0);
    // Again: it never overwrites keys or a state.
    let again = s.run(&["keygen", "--test-lms-height", "5"]);
    assert!(!again.status.success());
    assert!(
        stderr(&again).contains("never overwritten"),
        "{}",
        stderr(&again)
    );
    // What it printed names the public keys, never a private byte.
    let s2 = Signer {
        root: s.root.join("second"),
    };
    let out = s2.run(&["keygen", "--test-lms-height", "5"]);
    assert!(out.status.success());
    let text = stdout(&out);
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    for (f, printed) in [
        ("lms.pub", true),
        ("mldsa87.pub", true),
        ("lms.key", false),
        ("mldsa87.key", false),
    ] {
        let bytes = fs::read(s2.keys().join(f)).unwrap();
        assert_eq!(text.contains(&b64.encode(&bytes)), printed, "{f}");
        let hexed: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        assert!(!text.contains(&hexed[16..]) || printed, "{f}");
    }
    std::mem::forget(s2); // inside s.root, removed with it
}

#[test]
fn sign_writes_both_signatures_and_advances_the_leaf() {
    let s = Signer::new();
    let m = s.manifest("v1", "{\"name\":\"mirab-guest\"}\n");
    let out = s.sign(&m, &["--none-published"]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stdout(&out).contains("LMS leaf 0, 31 left"));
    assert_eq!(s.next(), 1);
    let v = s.run(&["verify", m.to_str().unwrap()]);
    assert!(v.status.success(), "{}", stderr(&v));
    // Each signature alone is not enough: a wrong one of either refuses.
    for ext in ["sig.lms", "sig.mldsa87"] {
        let p = sig(&m, ext);
        let good = fs::read(&p).unwrap();
        let mut bad = good.clone();
        bad[10] = if bad[10] == b'A' { b'B' } else { b'A' };
        fs::write(&p, &bad).unwrap();
        assert!(
            !s.run(&["verify", m.to_str().unwrap()]).status.success(),
            "{ext}"
        );
        fs::remove_file(&p).unwrap();
        assert!(
            !s.run(&["verify", m.to_str().unwrap()]).status.success(),
            "{ext}"
        );
        fs::write(&p, &good).unwrap();
    }
    let m2 = s.manifest("v2", "{\"name\":\"mirab-guest\",\"v\":2}\n");
    let out = s.sign(&m2, &["--published", m.to_str().unwrap()]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stdout(&out).contains("LMS leaf 1, 30 left"));
    assert_eq!(s.next(), 2);
}

#[test]
fn the_leaf_is_recorded_before_any_signature_is_written() {
    let s = Signer::new();
    let m = s.manifest("v1", "{}\n");
    // Nowhere to write the signatures: signing fails at the very end...
    let ro = s.root.join("read-only");
    fs::create_dir_all(&ro).unwrap();
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o500)).unwrap();
    let out = s.sign(&m, &["--none-published", "--out-dir", ro.to_str().unwrap()]);
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(!out.status.success());
    // ...after the state recorded leaf 0 as used.
    assert_eq!(s.next(), 1);
    assert_eq!(fs::read_dir(&ro).unwrap().count(), 0);
    let out = s.sign(&m, &["--none-published"]);
    assert!(stdout(&out).contains("LMS leaf 1,"), "{}", stdout(&out));
}

#[test]
fn a_missing_state_is_refused_never_started_again() {
    let s = Signer::new();
    fs::remove_file(s.state()).unwrap();
    let m = s.manifest("v1", "{}\n");
    let out = s.sign(&m, &["--none-published"]);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("no LMS state"), "{}", stderr(&out));
    assert!(!s.state().exists());
    assert!(!sig(&m, "sig.lms").exists());
}

#[test]
fn a_damaged_or_foreign_state_is_refused() {
    let s = Signer::new();
    let m = s.manifest("v1", "{}\n");
    let good = fs::read_to_string(s.state()).unwrap();
    fs::write(s.state(), good.replace("next 0", "next zero")).unwrap();
    assert!(stderr(&s.sign(&m, &["--none-published"])).contains("not a pq-sign LMS state"));
    let other = good.replace(
        &good[good.find("key ").unwrap() + 4..][..64],
        &"0".repeat(64),
    );
    fs::write(s.state(), other).unwrap();
    assert!(stderr(&s.sign(&m, &["--none-published"])).contains("belongs to LMS key"));
    assert!(!sig(&m, "sig.lms").exists());
}

#[test]
fn a_rolled_back_state_is_detected_from_what_was_published() {
    let s = Signer::new();
    let backup = fs::read(s.state()).unwrap(); // next 0
    let m1 = s.manifest("v1", "{\"v\":1}\n");
    assert!(s.sign(&m1, &["--none-published"]).status.success());
    let m2 = s.manifest("v2", "{\"v\":2}\n");
    assert!(
        s.sign(&m2, &["--published", m1.to_str().unwrap()])
            .status
            .success()
    );
    // The state goes back to before both (a restore, a copy).
    fs::write(s.state(), &backup).unwrap();
    let m3 = s.manifest("v3", "{\"v\":3}\n");
    let out = s.sign(&m3, &["--published", m2.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("rolled back"), "{}", stderr(&out));
    assert!(!sig(&m3, "sig.lms").exists());
    assert_eq!(s.next(), 0, "a refusal spends no leaf");
    // One step back is caught too: published leaf 1, state next 1.
    s.set_next(1);
    assert!(
        !s.sign(&m3, &["--published", m2.to_str().unwrap()])
            .status
            .success()
    );
    s.set_next(2);
    assert!(
        s.sign(&m3, &["--published", m2.to_str().unwrap()])
            .status
            .success()
    );
}

#[test]
fn a_published_signature_must_verify_and_a_fresh_key_needs_none() {
    let s = Signer::new();
    let m1 = s.manifest("v1", "{\"v\":1}\n");
    // Neither --published nor --none-published: refused.
    assert!(!s.sign(&m1, &[]).status.success());
    // A fresh key with nothing published: signs leaf 0.
    let out = s.sign(&m1, &["--none-published"]);
    assert!(stdout(&out).contains("LMS leaf 0,"), "{}", stderr(&out));
    // A published manifest whose signature isn't this key's: refused.
    let other = Signer::new();
    let mo = other.manifest("vo", "{\"other\":1}\n");
    assert!(other.sign(&mo, &["--none-published"]).status.success());
    let m2 = s.manifest("v2", "{\"v\":2}\n");
    let out = s.sign(&m2, &["--published", mo.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("does not verify"), "{}", stderr(&out));
    // A published manifest that was changed after signing: refused.
    fs::write(&m1, "{\"v\":1,\"x\":1}\n").unwrap();
    assert!(
        !s.sign(&m2, &["--published", m1.to_str().unwrap()])
            .status
            .success()
    );
    assert_eq!(s.next(), 1);
}

#[test]
fn one_signer_at_a_time() {
    let s = Signer::new();
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(s.root.join("state/lms.state.lock"))
        .unwrap();
    lock.try_lock().unwrap();
    let m = s.manifest("v1", "{}\n");
    let out = s.sign(&m, &["--none-published"]);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("signing lock"), "{}", stderr(&out));
    assert_eq!(s.next(), 0);
    lock.unlock().unwrap();
    drop::<File>(lock);
    assert!(s.sign(&m, &["--none-published"]).status.success());
}

#[test]
fn an_exhausted_key_says_so() {
    let s = Signer::new();
    let m = s.manifest("v1", "{}\n");
    s.set_next(31); // the last leaf of 32
    let out = s.sign(&m, &["--none-published"]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stdout(&out).contains("LMS leaf 31, 0 left"));
    let out = s.sign(&m, &["--none-published"]);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("exhausted"), "{}", stderr(&out));
    assert_eq!(s.next(), 32);
}

#[test]
fn a_private_key_others_can_read_is_refused() {
    let s = Signer::new();
    fs::set_permissions(s.keys().join("lms.key"), fs::Permissions::from_mode(0o644)).unwrap();
    let m = s.manifest("v1", "{}\n");
    let out = s.sign(&m, &["--none-published"]);
    assert!(!out.status.success());
    assert!(
        stderr(&out).contains("readable by its owner only"),
        "{}",
        stderr(&out)
    );
    assert_eq!(s.next(), 0, "no leaf is spent on a refusal");
}

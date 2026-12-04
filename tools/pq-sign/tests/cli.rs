// pq-sign as the signer runs it: keygen, `sign` on stdin and stdout, verify,
// and every refusal that keeps an LMS leaf from being used twice. A test
// build (`--features test-root`) reads its root from PQ_SIGN_TEST_ROOT and
// allows small trees (H5, 32 leaves); the code paths are the H20 ones.
#[cfg(not(feature = "test-root"))]
compile_error!("tools/pq-sign's CLI tests need a test build: cargo test --features test-root");
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_pq-sign");
static N: AtomicUsize = AtomicUsize::new(0);

struct Signer {
    root: PathBuf,
}

/// A manifest as it went out: its bytes and its LMS signature (base64), as
/// published or recorded.
#[derive(Clone)]
struct Released {
    manifest: Vec<u8>,
    lms: String,
}

/// What `sign` printed.
struct Sigs {
    lms: String,
    mldsa87: String,
    leaf: u64,
}

fn field<'a>(json: &'a str, key: &str) -> &'a str {
    let pat = format!("\"{key}\":");
    let at = json.find(&pat).expect(key) + pat.len();
    let rest = &json[at..];
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    &rest[..rest.find(['"', '}', ',']).unwrap()]
}

impl Signer {
    /// A fresh signer root with an H5 test key.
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
    fn command(&self, args: &[&str]) -> Command {
        let mut c = Command::new(BIN);
        c.args(args).env("PQ_SIGN_TEST_ROOT", &self.root);
        c
    }
    fn run(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }
    /// `sign` with this envelope on stdin, and these arguments (none, as
    /// the workflow runs it).
    fn sign_raw(&self, envelope: &str, args: &[&str]) -> Output {
        let mut a = vec!["sign"];
        a.extend_from_slice(args);
        let mut child = self
            .command(&a)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        feed(child.stdin.take().unwrap(), envelope.as_bytes());
        child.wait_with_output().unwrap()
    }
    fn envelope(manifest: &[u8], published: Option<&[Released]>) -> String {
        let mut e = format!("manifest {}\n", B64.encode(manifest));
        match published {
            None => e.push_str("none-published\n"),
            Some(list) => {
                for r in list {
                    e.push_str(&format!(
                        "published {} {}\n",
                        B64.encode(&r.manifest),
                        r.lms
                    ))
                }
            }
        }
        e
    }
    fn sign(&self, manifest: &[u8], published: Option<&[Released]>) -> Output {
        self.sign_raw(&Self::envelope(manifest, published), &[])
    }
    /// Sign, require success, and return the signatures.
    fn signed(&self, manifest: &[u8], published: Option<&[Released]>) -> (Sigs, Released) {
        let out = self.sign(manifest, published);
        assert!(out.status.success(), "{}", stderr(&out));
        let json = stdout(&out);
        let sigs = Sigs {
            lms: field(&json, "lms").to_string(),
            mldsa87: field(&json, "mldsa87").to_string(),
            leaf: field(&json, "leaf").parse().unwrap(),
        };
        let lms_key = field(&json, "lms_key");
        assert_eq!(lms_key.len(), 64, "{json}");
        let lms_pub = fs::read(self.keys().join("lms.pub")).unwrap();
        assert_eq!(lms_key, sha256_hex(&lms_pub));
        let r = Released {
            manifest: manifest.to_vec(),
            lms: sigs.lms.clone(),
        };
        (sigs, r)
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
    /// Write a manifest and its two signatures where `verify` reads them.
    fn files(&self, name: &str, manifest: &[u8], sigs: &Sigs) -> PathBuf {
        let d = self.root.join(name);
        fs::create_dir_all(&d).unwrap();
        let m = d.join("manifest.json");
        fs::write(&m, manifest).unwrap();
        fs::write(d.join("manifest.json.sig.lms"), format!("{}\n", sigs.lms)).unwrap();
        fs::write(
            d.join("manifest.json.sig.mldsa87"),
            format!("{}\n", sigs.mldsa87),
        )
        .unwrap();
        m
    }
}

impl Drop for Signer {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// Write `bytes` to a child's stdin and close it. pq-sign may refuse and
/// exit before reading it all (an argument, or more than the limit): a
/// broken pipe then is the expected race, not a failure; any other error is.
/// Each test asserts what pq-sign did from its exit code, stdout and state.
fn feed(mut stdin: std::process::ChildStdin, bytes: &[u8]) {
    match stdin.write_all(bytes) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => {}
        Err(e) => panic!("writing pq-sign's stdin: {e}"),
    }
}

fn sha256_hex(b: &[u8]) -> String {
    use aws_lc_rs::digest::{SHA256, digest};
    digest(&SHA256, b)
        .as_ref()
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}
fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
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
    for (f, printed) in [
        ("lms.pub", true),
        ("mldsa87.pub", true),
        ("lms.key", false),
        ("mldsa87.key", false),
    ] {
        let bytes = fs::read(s2.keys().join(f)).unwrap();
        assert_eq!(text.contains(&B64.encode(&bytes)), printed, "{f}");
    }
    std::mem::forget(s2); // inside s.root, removed with it
}

#[test]
fn sign_takes_no_argument_at_all() {
    let s = Signer::new();
    let env = Signer::envelope(b"{}\n", None);
    let elsewhere = s.root.join("elsewhere");
    let other_state = elsewhere.join("lms.state");
    for args in [
        vec!["--state", other_state.to_str().unwrap()],
        vec!["--key-dir", elsewhere.to_str().unwrap()],
        vec!["manifest.json"],
        vec![""],
        vec!["--none-published"],
    ] {
        let out = s.sign_raw(&env, &args);
        assert!(!out.status.success(), "{args:?}");
        assert!(
            stderr(&out).contains("takes no arguments"),
            "{args:?}: {}",
            stderr(&out)
        );
        assert!(stdout(&out).is_empty());
    }
    assert_eq!(s.next(), 0, "no leaf is spent on a refusal");
    // status and version take none either.
    assert!(!s.run(&["status", "--state", "x"]).status.success());
    assert!(!s.run(&["version", "x"]).status.success());
}

#[test]
fn sign_round_trip_on_stdin_and_stdout() {
    let s = Signer::new();
    let m1 = b"{\"name\":\"mirab-guest\"}\n".to_vec();
    let (sigs, r1) = s.signed(&m1, None);
    assert_eq!(sigs.leaf, 0);
    assert_eq!(s.next(), 1);
    assert_eq!(
        B64.decode(&sigs.lms).unwrap().len(),
        4 + 4 + 24 + 51 * 24 + 4 + 5 * 24
    );
    assert_eq!(B64.decode(&sigs.mldsa87).unwrap().len(), 4627);
    let path = s.files("v1", &m1, &sigs);
    let v = s.run(&["verify", path.to_str().unwrap()]);
    assert!(v.status.success(), "{}", stderr(&v));
    // Each signature alone is not enough: a wrong or missing one refuses.
    for ext in ["sig.lms", "sig.mldsa87"] {
        let p = path.with_file_name(format!("manifest.json.{ext}"));
        let good = fs::read(&p).unwrap();
        let mut bad = good.clone();
        bad[10] = if bad[10] == b'A' { b'B' } else { b'A' };
        fs::write(&p, &bad).unwrap();
        assert!(!s.run(&["verify", path.to_str().unwrap()]).status.success());
        fs::remove_file(&p).unwrap();
        assert!(!s.run(&["verify", path.to_str().unwrap()]).status.success());
        fs::write(&p, &good).unwrap();
    }
    let (sigs2, _) = s.signed(b"{\"v\":2}\n", Some(&[r1]));
    assert_eq!(sigs2.leaf, 1);
    assert_eq!(s.next(), 2);
    // Malformed envelopes.
    for bad in [
        "",
        "none-published\n",
        "manifest !!!\nnone-published\n",
        "manifest e30K\n",
        "manifest e30K\nnone-published\npublished e30K e30K\n",
        "manifest e30K\nsomething else\n",
    ] {
        let out = s.sign_raw(bad, &[]);
        assert!(!out.status.success(), "{bad:?}");
    }
    assert_eq!(s.next(), 2);
}

#[test]
fn the_leaf_is_recorded_before_any_signature_is_released() {
    let s = Signer::new();
    // The signatures can't be delivered (stdout closed before they're
    // written): signing fails at the very end...
    let mut child = s
        .command(&["sign"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdout.take());
    feed(
        child.stdin.take().unwrap(),
        Signer::envelope(b"{}\n", None).as_bytes(),
    );
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success());
    // ...after the state recorded leaf 0 as used: it is never handed out
    // again, even though no signature left the process.
    assert!(out.stdout.is_empty());
    assert_eq!(s.next(), 1);
}

#[test]
fn a_missing_state_is_refused_never_started_again() {
    let s = Signer::new();
    fs::remove_file(s.state()).unwrap();
    let out = s.sign(b"{}\n", None);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("no LMS state"), "{}", stderr(&out));
    assert!(!s.state().exists());
    assert!(stdout(&out).is_empty());
}

#[test]
fn a_damaged_or_foreign_state_is_refused() {
    let s = Signer::new();
    let good = fs::read_to_string(s.state()).unwrap();
    fs::write(s.state(), good.replace("next 0", "next zero")).unwrap();
    assert!(stderr(&s.sign(b"{}\n", None)).contains("not a pq-sign LMS state"));
    let other = good.replace(
        &good[good.find("key ").unwrap() + 4..][..64],
        &"0".repeat(64),
    );
    fs::write(s.state(), other).unwrap();
    assert!(stderr(&s.sign(b"{}\n", None)).contains("belongs to LMS key"));
}

#[test]
fn a_rolled_back_state_is_caught_from_the_published_leaf_on_stdin() {
    let s = Signer::new();
    let backup = fs::read(s.state()).unwrap(); // next 0
    let (_, r1) = s.signed(b"{\"v\":1}\n", None);
    let (_, r2) = s.signed(b"{\"v\":2}\n", Some(&[r1]));
    // The state goes back to before both (a restore, a copy).
    fs::write(s.state(), &backup).unwrap();
    let out = s.sign(b"{\"v\":3}\n", Some(std::slice::from_ref(&r2)));
    assert!(!out.status.success());
    assert!(stderr(&out).contains("rolled back"), "{}", stderr(&out));
    assert!(stdout(&out).is_empty());
    assert_eq!(s.next(), 0, "a refusal spends no leaf");
    // One step back is caught too: published leaf 1, state next 1.
    s.set_next(1);
    assert!(
        !s.sign(b"{\"v\":3}\n", Some(std::slice::from_ref(&r2)))
            .status
            .success()
    );
    s.set_next(2);
    assert!(s.sign(b"{\"v\":3}\n", Some(&[r2])).status.success());
}

#[test]
fn none_published_is_refused_once_the_key_has_signed() {
    let s = Signer::new();
    // A fresh key: nothing is out, so none-published is true and allowed.
    let (sigs, _) = s.signed(b"{\"v\":1}\n", None);
    assert_eq!(sigs.leaf, 0);
    // From then on it can't be: records that went missing (a 404) are an
    // error, not "nothing published".
    let out = s.sign(b"{\"v\":2}\n", None);
    assert!(!out.status.success());
    assert!(
        stderr(&out).contains("this key has signed 1 time(s)"),
        "{}",
        stderr(&out)
    );
    assert_eq!(s.next(), 1, "a refusal spends no leaf");
    // A state rolled back all the way to 0 still passes this check: that is
    // what the published records are for (the test above).
}

#[test]
fn a_leaf_released_but_never_published_is_caught_by_its_record() {
    // The review's case: leaf 4 signs m5, publishing m5 fails, the state is
    // restored to next 4, and the next run passes only the last published
    // manifest (m4, leaf 3). pq-sign alone can't know leaf 4 went out; the
    // released-leaf record (guest.yml's `record` job, written before any
    // upload) is what tells it.
    let s = Signer::new();
    let mut last = None;
    for v in 1..=4 {
        let m = format!("{{\"v\":{v}}}\n").into_bytes();
        let published: Vec<Released> = last.iter().cloned().collect();
        let (_, r) = s.signed(&m, if v == 1 { None } else { Some(&published) });
        last = Some(r);
    }
    let m4 = last.unwrap();
    let backup = fs::read(s.state()).unwrap(); // next 4
    let (sigs5, m5) = s.signed(b"{\"v\":5}\n", Some(std::slice::from_ref(&m4)));
    assert_eq!(sigs5.leaf, 4);
    fs::write(s.state(), &backup).unwrap();
    // With the record of leaf 4: refused.
    let out = s.sign(b"{\"v\":6}\n", Some(&[m4.clone(), m5]));
    assert!(!out.status.success());
    assert!(stderr(&out).contains("used LMS leaf 4"), "{}", stderr(&out));
    assert_eq!(s.next(), 4);
    // Without it, the reuse goes through: why the record must exist.
    let (sigs6, _) = s.signed(b"{\"v\":6}\n", Some(&[m4]));
    assert_eq!(sigs6.leaf, 4);
}

#[test]
fn a_published_signature_must_verify() {
    let s = Signer::new();
    let (_, r1) = s.signed(b"{\"v\":1}\n", None);
    // Neither published nor none-published: refused.
    assert!(!s.sign_raw("manifest e30K\n", &[]).status.success());
    // A published manifest whose signature isn't this key's: refused.
    let other = Signer::new();
    let (_, ro) = other.signed(b"{\"other\":1}\n", None);
    let out = s.sign(b"{\"v\":2}\n", Some(&[ro]));
    assert!(!out.status.success());
    assert!(stderr(&out).contains("does not verify"), "{}", stderr(&out));
    // A published manifest changed after signing: refused.
    let changed = Released {
        manifest: b"{\"v\":1,\"x\":1}\n".to_vec(),
        lms: r1.lms,
    };
    assert!(!s.sign(b"{\"v\":2}\n", Some(&[changed])).status.success());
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
    let out = s.sign(b"{}\n", None);
    assert!(!out.status.success());
    assert!(stderr(&out).contains("signing lock"), "{}", stderr(&out));
    assert_eq!(s.next(), 0);
    lock.unlock().unwrap();
    drop::<File>(lock);
    assert!(s.sign(b"{}\n", None).status.success());
}

#[test]
fn an_exhausted_key_says_so() {
    let s = Signer::new();
    let (_, r) = s.signed(b"{}\n", None);
    s.set_next(31); // the last leaf of 32
    let (sigs, r31) = s.signed(b"{\"v\":31}\n", Some(&[r]));
    assert_eq!(sigs.leaf, 31);
    let out = s.sign(b"{\"v\":32}\n", Some(&[r31]));
    assert!(!out.status.success());
    assert!(stderr(&out).contains("exhausted"), "{}", stderr(&out));
    assert_eq!(s.next(), 32);
}

#[test]
fn a_private_key_others_can_read_is_refused() {
    let s = Signer::new();
    fs::set_permissions(s.keys().join("lms.key"), fs::Permissions::from_mode(0o644)).unwrap();
    let out = s.sign(b"{}\n", None);
    assert!(!out.status.success());
    assert!(
        stderr(&out).contains("readable by its owner only"),
        "{}",
        stderr(&out)
    );
    assert_eq!(s.next(), 0, "no leaf is spent on a refusal");
}

#[test]
fn stdin_over_the_limit_is_refused_not_cut_short() {
    let s = Signer::new();
    // Laid out so that cut at 16 MiB it is still a valid envelope, for the
    // first 300 bytes of the manifest: signed as it was, that is the bug.
    let manifest = vec![b'x'; 600];
    let b64 = B64.encode(&manifest);
    let head = "none-published\n";
    let pad = "\n".repeat((16 << 20) - head.len() - "manifest ".len() - 400);
    let env = format!("{head}{pad}manifest {b64}\n");
    assert!(env.len() > 16 << 20);
    let mut child = s
        .command(&["sign"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // It stops reading at the limit, before all of it is written.
    feed(child.stdin.take().unwrap(), env.as_bytes());
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success());
    assert!(
        stderr(&out).contains("over 16777216 bytes"),
        "{}",
        stderr(&out)
    );
    assert!(stdout(&out).is_empty());
    assert_eq!(s.next(), 0, "no leaf is spent on a refusal");
    // Exactly at the limit is fine.
    let envelope = Signer::envelope(b"{\"v\":1}\n", None);
    let pad = "\n".repeat((16 << 20) - envelope.len());
    let out = s.sign_raw(&format!("{pad}{envelope}"), &[]);
    assert!(out.status.success(), "{}", stderr(&out));
}

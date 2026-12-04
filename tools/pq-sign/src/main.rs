// pq-sign: signs mirab-guest manifests with both LMS (SHA-256/192,
// SP 800-208) and ML-DSA-87 (FIPS 204), on our signing machine only
// (addiscorp/aps#29, Sami 3 Dec: post-quantum only, CNSA 2.0). mirab
// requires both signatures (src/isolation/guest-image.ts).
//
//   pq-sign keygen
//   pq-sign sign          stdin: the envelope below; stdout: the signatures
//   pq-sign verify <manifest.json> [--sig-dir DIR]
//   pq-sign status
//   pq-sign version
//
// The paths are constants: keys in /Volumes/pq-signer/keys, the LMS state at
// /Volumes/pq-signer/state/lms.state. `sign` takes no argument at all, so a
// sudoers rule for exactly `/usr/local/libexec/pq-sign sign` (that word and
// nothing after it; sudo's env_reset left on) lets the runner ask for a
// signature and nothing else: it can't name another key or state. Only a
// test build (`--features test-root`) reads another root, from
// PQ_SIGN_TEST_ROOT; the release binary has no way to.
//
// `sign` reads, on stdin, one line each:
//   manifest <base64 of the manifest's exact bytes>                 once
//   published <base64 of a manifest> <base64 of its LMS signature>  any number
//   none-published                                                  instead of published
// (at most 16 MiB in all: more is refused, never cut short) and writes on
// stdout one JSON object:
//   {"lms":"<base64>","mldsa87":"<base64>","leaf":<q>,"lms_key":"<sha256 of lms.pub>"}
// docs/VM.md "Signing mirab-guest" has the formats and the custody model.
mod lms;
mod state;

use aws_lc_rs::digest::{SHA256, digest};
use aws_lc_rs::signature::{
    KeyPair, ML_DSA_87, ML_DSA_87_SIGNING, PqdsaKeyPair, UnparsedPublicKey,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// Everything pq-sign touches lives under here, fixed at build time.
const ROOT: &str = "/Volumes/pq-signer";

/// The key directory and the state file: under ROOT, or, in a test build
/// only, under PQ_SIGN_TEST_ROOT.
fn paths() -> (PathBuf, PathBuf) {
    #[cfg(feature = "test-root")]
    let root = std::env::var_os("PQ_SIGN_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(ROOT));
    #[cfg(not(feature = "test-root"))]
    let root = PathBuf::from(ROOT);
    (root.join("keys"), root.join("state").join("lms.state"))
}

const LMS_KEY: &str = "lms.key";
const LMS_PUB: &str = "lms.pub";
const MLDSA_KEY: &str = "mldsa87.key";
const MLDSA_PUB: &str = "mldsa87.pub";
const SIG_LMS: &str = "sig.lms";
const SIG_MLDSA: &str = "sig.mldsa87";

/// FIPS 204 ML-DSA-87: 32-byte seed ξ, 2592-byte public key, 4627-byte
/// signature.
const MLDSA_SEED_LEN: usize = 32;
const MLDSA_PUB_LEN: usize = 2592;
const MLDSA_SIG_LEN: usize = 4627;

/// The most `sign` reads on stdin: a manifest is ~10 KB, each released
/// record ~15 KB as base64.
const STDIN_LIMIT: u64 = 16 << 20;

/// Say so when this few leaves are left.
const LOW_WATER: u64 = 10_000;

fn sha256_hex(b: &[u8]) -> String {
    digest(&SHA256, b)
        .as_ref()
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

fn random<const L: usize>() -> Result<[u8; L], String> {
    let mut b = [0u8; L];
    aws_lc_rs::rand::fill(&mut b).map_err(|_| "no randomness from the system".to_string())?;
    Ok(b)
}

/// A private key file: only its owner may read it.
fn read_private(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(format!(
            "refusing {}: mode {mode:o}; a private key is readable by its owner only (0600)",
            path.display()
        ));
    }
    fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn read(path: &Path) -> Result<Vec<u8>, String> {
    fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// A signature file: base64 of the raw signature, one line.
fn read_sig(path: &Path) -> Result<Vec<u8>, String> {
    let t = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    B64.decode(t.strip_suffix('\n').unwrap_or(&t))
        .map_err(|_| format!("{} is not one line of base64", path.display()))
}

/// `<dir>/<manifest file name>.<ext>`.
fn sig_path(dir: &Path, manifest: &Path, ext: &str) -> PathBuf {
    let name = manifest
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    dir.join(format!("{name}.{ext}"))
}

fn dir_of(p: &Path) -> PathBuf {
    match p.parent() {
        Some(d) if !d.as_os_str().is_empty() => d.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

fn mldsa_pair(seed: &[u8]) -> Result<PqdsaKeyPair, String> {
    if seed.len() != MLDSA_SEED_LEN {
        return Err(format!(
            "mldsa87.key is {} bytes, not a {MLDSA_SEED_LEN}-byte ML-DSA-87 seed",
            seed.len()
        ));
    }
    PqdsaKeyPair::from_seed(&ML_DSA_87_SIGNING, seed)
        .map_err(|_| "mldsa87.key is not an ML-DSA-87 seed".to_string())
}

fn mldsa_verify(public: &[u8], message: &[u8], sig: &[u8]) -> Result<(), String> {
    if sig.len() != MLDSA_SIG_LEN {
        return Err(format!(
            "an ML-DSA-87 signature is {MLDSA_SIG_LEN} bytes, this is {}",
            sig.len()
        ));
    }
    UnparsedPublicKey::new(&ML_DSA_87, public)
        .verify(message, sig)
        .map_err(|_| "the ML-DSA-87 signature does not verify".to_string())
}

/// An LMS public key of our family: SHA-256/192 with LMOTS_SHA256_N24_W4.
/// (mirab accepts only H20; smaller trees are for tests.)
fn ours(public: &[u8]) -> Result<lms::Params, String> {
    let p = lms::public_params(public)?;
    if p.n != 24 || p.ots_type != 0x07 {
        return Err("lms.pub is not an LMS SHA-256/192 W4 key".into());
    }
    Ok(p)
}

struct Keys {
    lms_pub: Vec<u8>,
    lms: lms::Params,
    ml_pub: Vec<u8>,
}

fn public_keys(dir: &Path) -> Result<Keys, String> {
    let lms_pub = read(&dir.join(LMS_PUB))?;
    let lms = ours(&lms_pub)?;
    let ml_pub = read(&dir.join(MLDSA_PUB))?;
    if ml_pub.len() != MLDSA_PUB_LEN {
        return Err(format!(
            "{} is {} bytes, not an ML-DSA-87 public key ({MLDSA_PUB_LEN})",
            dir.join(MLDSA_PUB).display(),
            ml_pub.len()
        ));
    }
    Ok(Keys {
        lms_pub,
        lms,
        ml_pub,
    })
}

struct Args {
    positional: Vec<String>,
    key_dir: PathBuf,
    state: PathBuf,
    sig_dir: Option<PathBuf>,
    test_lms_height: Option<u8>,
}

/// Each command's arguments. `sign`, `status` and `version` take none.
fn parse(cmd: &str, argv: &[String]) -> Result<Args, String> {
    let (key_dir, state) = paths();
    let mut a = Args {
        positional: vec![],
        key_dir,
        state,
        sig_dir: None,
        test_lms_height: None,
    };
    if matches!(cmd, "sign" | "status" | "version" | "--version") && !argv.is_empty() {
        return Err(format!(
            "pq-sign {cmd} takes no arguments (it reads its input on stdin; its paths are fixed)\n{USAGE}"
        ));
    }
    let mut it = argv.iter();
    while let Some(x) = it.next() {
        let mut val = || {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{x} needs a value"))
        };
        match (cmd, x.as_str()) {
            ("verify", "--sig-dir") => a.sig_dir = Some(val()?.into()),
            // A small tree, in a test build only: mirab accepts H20 keys alone.
            #[cfg(feature = "test-root")]
            ("keygen", "--test-lms-height") => {
                a.test_lms_height = Some(
                    val()?
                        .parse()
                        .map_err(|_| "--test-lms-height takes 5, 10 or 15")?,
                )
            }
            ("verify", p) if !p.starts_with("--") && a.positional.is_empty() => {
                a.positional.push(p.to_string())
            }
            _ => return Err(format!("pq-sign {cmd}: unexpected argument {x}\n{USAGE}")),
        }
    }
    Ok(a)
}

const USAGE: &str = "usage:
  pq-sign keygen
  pq-sign sign            (stdin: manifest / published / none-published lines; stdout: JSON)
  pq-sign verify <manifest.json> [--sig-dir DIR]
  pq-sign status
  pq-sign version
keys: /Volumes/pq-signer/keys   state: /Volumes/pq-signer/state/lms.state (fixed)";

fn keygen(a: &Args) -> Result<(), String> {
    let height = a.test_lms_height.unwrap_or(lms::HEIGHT);
    let params = lms::Params::sha256_192_w4(height)
        .filter(|p| p.h <= lms::HEIGHT)
        .ok_or(format!("no LMS tree of height {height} here"))?;
    for n in [LMS_KEY, LMS_PUB, MLDSA_KEY, MLDSA_PUB] {
        let p = a.key_dir.join(n);
        if fs::symlink_metadata(&p).is_ok() {
            return Err(format!(
                "refusing keygen: {} exists; keys are never overwritten",
                p.display()
            ));
        }
    }
    if fs::symlink_metadata(&a.state).is_ok() {
        return Err(format!(
            "refusing keygen: {} exists; an LMS state is never replaced",
            a.state.display()
        ));
    }
    for d in [a.key_dir.clone(), dir_of(&a.state)] {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&d)
            .map_err(|e| format!("{}: {e}", d.display()))?;
    }
    if height != lms::HEIGHT {
        eprintln!(
            "pq-sign: a TEST key, LMS tree height {height}: mirab accepts height {} only",
            lms::HEIGHT
        );
    }
    eprintln!("pq-sign: computing the LMS tree (2^{height} leaves) on every core");
    let started = std::time::Instant::now();
    let key = lms::PrivateKey {
        params,
        i: random::<16>()?,
        seed: random::<24>()?.to_vec(),
    };
    let lms_pub = key.public_key();
    let seed = random::<MLDSA_SEED_LEN>()?;
    let ml = mldsa_pair(&seed)?;
    let ml_pub = ml.public_key().as_ref().to_vec();
    if ml_pub.len() != MLDSA_PUB_LEN {
        return Err("AWS-LC gave an ML-DSA-87 public key of another length".into());
    }
    // ML-DSA-87 signs and verifies once before anything is written. (The
    // LMS key is checked by every signature: `sign` recomputes the public
    // key from lms.key and compares it with lms.pub.)
    let mut probe = vec![0u8; MLDSA_SIG_LEN];
    let n = ml
        .sign(b"pq-sign keygen", &mut probe)
        .map_err(|_| "ML-DSA-87 signing failed")?;
    mldsa_verify(&ml_pub, b"pq-sign keygen", &probe[..n])?;

    state::write_durable(&a.key_dir.join(LMS_KEY), &key.to_bytes(), false)?;
    state::write_durable(&a.key_dir.join(LMS_PUB), &lms_pub, false)?;
    state::write_durable(&a.key_dir.join(MLDSA_KEY), &seed, false)?;
    state::write_durable(&a.key_dir.join(MLDSA_PUB), &ml_pub, false)?;
    state::create(
        &a.state,
        &state::State {
            key: sha256_hex(&lms_pub),
            next: 0,
        },
    )?;
    eprintln!("pq-sign: keys written in {:.1?}", started.elapsed());
    println!("mirab-guest public keys, for src/isolation/guest-keys.ts:");
    println!(
        "lms     LMS_SHA256_M24_H{height} / LMOTS_SHA256_N24_W4, {} bytes",
        lms_pub.len()
    );
    println!("  base64 {}", B64.encode(&lms_pub));
    println!("  sha256 {}", sha256_hex(&lms_pub));
    println!("mldsa87 ML-DSA-87, {} bytes", ml_pub.len());
    println!("  base64 {}", B64.encode(&ml_pub));
    println!("  sha256 {}", sha256_hex(&ml_pub));
    println!("LMS signatures: {}", params.leaves());
    Ok(())
}

/// What is already public for rewind detection: each manifest signed by
/// this key, with its LMS signature (published, or recorded as released).
enum Published {
    These(Vec<(String, Vec<u8>, Vec<u8>)>),
    /// Nothing signed by this key is public: allowed only before the key's
    /// first signature (the state's next leaf is 0).
    Nothing,
}

struct Signed {
    /// sha256 of lms.pub: what the release ledger is kept under.
    lms_key: String,
    lms: Vec<u8>,
    mldsa87: Vec<u8>,
    q: u64,
    left: u64,
}

/// Sign `message` with both keys, under every state safeguard (docs/VM.md
/// "Signing mirab-guest"): the lock, the state's key, rewind detection,
/// exhaustion, the leaf recorded durably before any signature exists, and
/// both signatures verified before they are returned.
fn sign_core(a: &Args, message: &[u8], published: &Published) -> Result<Signed, String> {
    // 1. One signer at a time, for everything below.
    let _lock = state::lock(&a.state)?;
    // 2. The state, which must be this key's.
    let keys = public_keys(&a.key_dir)?;
    let st = state::read(&a.state)?;
    let fp = sha256_hex(&keys.lms_pub);
    if st.key != fp {
        return Err(format!(
            "refusing to sign: {} belongs to LMS key {}, but {} is {fp}",
            a.state.display(),
            st.key,
            a.key_dir.join(LMS_PUB).display()
        ));
    }
    // 3. Rewind detection: every published (or recorded) signature by this
    //    key used a leaf below the state's next one. "Nothing published" is
    //    believed only of a key that has never signed.
    match published {
        Published::Nothing if st.next > 0 => {
            return Err(format!(
                "refusing to sign: none-published, but this key has signed {} time(s) (the state's next leaf is {}). Once a key has signed, what it released must be given (published lines), or a rolled-back state would go unnoticed; a record that has gone missing is an error, not \"nothing published\".",
                st.next, st.next
            ));
        }
        Published::Nothing => {}
        Published::These(list) => {
            for (name, body, sig) in list {
                let q = lms::verify(&keys.lms_pub, body, sig).map_err(|e| {
                    format!(
                        "refusing to sign: the published {name} does not verify with this LMS key ({e})"
                    )
                })?;
                if u64::from(q) >= st.next {
                    return Err(format!(
                        "refusing to sign: {name} used LMS leaf {q}, but the state's next leaf is {}. The state was rolled back (restored, copied or edited): signing would use a one-time key twice. Never edit the state; retire this key (keygen, and a mirab release with the new keys).",
                        st.next
                    ));
                }
            }
        }
    }
    // 4. Exhaustion.
    let total = keys.lms.leaves();
    if st.next >= total {
        return Err(format!(
            "refusing to sign: the LMS key is exhausted, all {total} signatures are used. Run keygen for new keys and release a mirab with them."
        ));
    }
    // 5. The private keys, read before a leaf is spent.
    let key = lms::PrivateKey::from_bytes(&read_private(&a.key_dir.join(LMS_KEY))?)?;
    if key.params != keys.lms {
        return Err("lms.key and lms.pub are different LMS parameter sets".into());
    }
    let ml = mldsa_pair(&read_private(&a.key_dir.join(MLDSA_KEY))?)?;
    if ml.public_key().as_ref() != keys.ml_pub.as_slice() {
        return Err("mldsa87.key is not the private half of mldsa87.pub".into());
    }
    let q = st.next;
    // 6. The leaf is spent, durably, before any signature exists.
    state::save(
        &a.state,
        &state::State {
            key: st.key.clone(),
            next: q + 1,
        },
    )?;
    // 7. Both signatures, each checked with its public key.
    let (lms_sig, from_tree) = key.sign(q as u32, &random::<24>()?, message)?;
    if from_tree != keys.lms_pub {
        return Err("lms.key is not the private half of lms.pub".into());
    }
    if lms::verify(&keys.lms_pub, message, &lms_sig)? != q as u32 {
        return Err("the LMS signature names another leaf".into());
    }
    let mut ml_sig = vec![0u8; MLDSA_SIG_LEN];
    let n = ml
        .sign(message, &mut ml_sig)
        .map_err(|_| "ML-DSA-87 signing failed")?;
    ml_sig.truncate(n);
    mldsa_verify(&keys.ml_pub, message, &ml_sig)?;
    let left = total - q - 1;
    if left < LOW_WATER {
        eprintln!("pq-sign: warning: only {left} LMS signatures left; plan a key rotation");
    }
    Ok(Signed {
        lms_key: fp,
        lms: lms_sig,
        mldsa87: ml_sig,
        q,
        left,
    })
}

/// `sign`: every input on stdin, the signatures on stdout (the envelope at
/// the top of this file), so the runner, another user, asks through
/// `sudo -u pq-signer` and shares no file with it.
fn sign(a: &Args) -> Result<(), String> {
    use std::io::Read;
    // Read one byte past the limit, so more than it is refused, never cut
    // short (a cut manifest would be signed as it is).
    let mut raw = Vec::new();
    std::io::stdin()
        .take(STDIN_LIMIT + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("stdin: {e}"))?;
    if raw.len() as u64 > STDIN_LIMIT {
        return Err(format!(
            "sign: stdin is over {STDIN_LIMIT} bytes; refusing rather than signing part of it"
        ));
    }
    let input = String::from_utf8(raw).map_err(|_| "sign: stdin is not UTF-8".to_string())?;
    let b64 = |what: &str, t: &str| {
        B64.decode(t)
            .map_err(|_| format!("sign: {what} is not base64"))
    };
    let (mut manifest, mut list, mut nothing) = (None, vec![], false);
    for (i, line) in input.lines().enumerate() {
        let words: Vec<&str> = line.split(' ').collect();
        match words.as_slice() {
            ["manifest", m] if manifest.is_none() => manifest = Some(b64("the manifest", m)?),
            ["published", m, sig] => list.push((
                format!("published manifest {}", list.len() + 1),
                b64("a published manifest", m)?,
                b64("a published signature", sig)?,
            )),
            ["none-published"] => nothing = true,
            [""] => {}
            _ => {
                return Err(format!(
                    "sign: line {} is not one of manifest, published, none-published",
                    i + 1
                ));
            }
        }
    }
    let message = manifest.ok_or("sign: no manifest line")?;
    if list.is_empty() != nothing {
        return Err("sign needs published lines or a none-published line, not both".into());
    }
    let published = if nothing {
        Published::Nothing
    } else {
        Published::These(list)
    };
    let s = sign_core(a, &message, &published)?;
    // Base64 and a number: nothing to escape.
    println!(
        "{{\"lms\":\"{}\",\"mldsa87\":\"{}\",\"leaf\":{},\"lms_key\":\"{}\"}}",
        B64.encode(&s.lms),
        B64.encode(&s.mldsa87),
        s.q,
        s.lms_key
    );
    eprintln!(
        "pq-sign: signed a manifest (sha256 {}): LMS leaf {}, {} left; ML-DSA-87",
        sha256_hex(&message),
        s.q,
        s.left
    );
    Ok(())
}

fn verify(a: &Args) -> Result<(), String> {
    let [manifest] = a.positional.as_slice() else {
        return Err(USAGE.into());
    };
    let manifest = PathBuf::from(manifest);
    let keys = public_keys(&a.key_dir)?;
    let message = read(&manifest)?;
    let dir = a.sig_dir.clone().unwrap_or_else(|| dir_of(&manifest));
    let q = lms::verify(
        &keys.lms_pub,
        &message,
        &read_sig(&sig_path(&dir, &manifest, SIG_LMS))?,
    )?;
    mldsa_verify(
        &keys.ml_pub,
        &message,
        &read_sig(&sig_path(&dir, &manifest, SIG_MLDSA))?,
    )?;
    println!(
        "{}: LMS (leaf {q}) and ML-DSA-87 both verify (lms {}, mldsa87 {})",
        manifest.display(),
        sha256_hex(&keys.lms_pub),
        sha256_hex(&keys.ml_pub)
    );
    Ok(())
}

fn status(a: &Args) -> Result<(), String> {
    let keys = public_keys(&a.key_dir)?;
    let st = state::read(&a.state)?;
    let total = keys.lms.leaves();
    println!(
        "lms     sha256 {} (H{}, {total} signatures)",
        sha256_hex(&keys.lms_pub),
        keys.lms.h
    );
    println!("mldsa87 sha256 {}", sha256_hex(&keys.ml_pub));
    println!(
        "state   next leaf {}, {} left{}",
        st.next,
        total.saturating_sub(st.next),
        if st.key == sha256_hex(&keys.lms_pub) {
            ""
        } else {
            " (THE STATE BELONGS TO ANOTHER KEY)"
        }
    );
    Ok(())
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let Some((cmd, rest)) = argv.split_first() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let run = || -> Result<(), String> {
        let a = parse(cmd, rest)?;
        match cmd.as_str() {
            "keygen" => keygen(&a),
            "sign" => sign(&a),
            "verify" => verify(&a),
            "status" => status(&a),
            "version" | "--version" => {
                println!(
                    "pq-sign {} (LMS_SHA256_M24_H20 + LMOTS_SHA256_N24_W4; ML-DSA-87 by aws-lc-rs 1.19.0; root {})",
                    env!("CARGO_PKG_VERSION"),
                    if cfg!(feature = "test-root") {
                        "TEST BUILD: PQ_SIGN_TEST_ROOT"
                    } else {
                        ROOT
                    }
                );
                Ok(())
            }
            _ => Err(USAGE.into()),
        }
    };
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("pq-sign: {e}");
            ExitCode::FAILURE
        }
    }
}

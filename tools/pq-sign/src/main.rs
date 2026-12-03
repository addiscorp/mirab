// pq-sign: signs mirab-guest manifests with both LMS (SHA-256/192,
// SP 800-208) and ML-DSA-87 (FIPS 204), on our signing machine only
// (addiscorp/aps#29, Sami 3 Dec: post-quantum only, CNSA 2.0). mirab
// requires both signatures (src/isolation/guest-image.ts).
//
//   pq-sign keygen [--key-dir DIR] [--state FILE]
//   pq-sign sign <manifest.json> [--key-dir DIR] [--state FILE]
//                (--published <manifest.json>)... | --none-published
//                [--out-dir DIR]
//   pq-sign verify <manifest.json> [--key-dir DIR] [--sig-dir DIR]
//   pq-sign status [--key-dir DIR] [--state FILE]
//   pq-sign version
//
// Defaults: --key-dir /Volumes/pq-signer/keys,
//           --state /Volumes/pq-signer/state/lms.state.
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

const DEFAULT_KEY_DIR: &str = "/Volumes/pq-signer/keys";
const DEFAULT_STATE: &str = "/Volumes/pq-signer/state/lms.state";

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
    out_dir: Option<PathBuf>,
    sig_dir: Option<PathBuf>,
    published: Vec<PathBuf>,
    none_published: bool,
    test_lms_height: Option<u8>,
}

fn parse(argv: &[String]) -> Result<Args, String> {
    let mut a = Args {
        positional: vec![],
        key_dir: DEFAULT_KEY_DIR.into(),
        state: DEFAULT_STATE.into(),
        out_dir: None,
        sig_dir: None,
        published: vec![],
        none_published: false,
        test_lms_height: None,
    };
    let mut it = argv.iter();
    while let Some(x) = it.next() {
        let mut val = || {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{x} needs a value"))
        };
        match x.as_str() {
            "--key-dir" => a.key_dir = val()?.into(),
            "--state" => a.state = val()?.into(),
            "--out-dir" => a.out_dir = Some(val()?.into()),
            "--sig-dir" => a.sig_dir = Some(val()?.into()),
            "--published" => a.published.push(val()?.into()),
            "--none-published" => a.none_published = true,
            // A small tree, for tests only: mirab accepts H20 keys alone.
            "--test-lms-height" => {
                a.test_lms_height = Some(
                    val()?
                        .parse()
                        .map_err(|_| "--test-lms-height takes 5, 10 or 15")?,
                )
            }
            s if s.starts_with("--") => return Err(format!("unknown flag {s}\n{USAGE}")),
            _ => a.positional.push(x.clone()),
        }
    }
    Ok(a)
}

const USAGE: &str = "usage:
  pq-sign keygen [--key-dir DIR] [--state FILE]
  pq-sign sign <manifest.json> [--key-dir DIR] [--state FILE]
               (--published <manifest.json>)... | --none-published [--out-dir DIR]
  pq-sign verify <manifest.json> [--key-dir DIR] [--sig-dir DIR]
  pq-sign status [--key-dir DIR] [--state FILE]
  pq-sign version
defaults: --key-dir /Volumes/pq-signer/keys  --state /Volumes/pq-signer/state/lms.state";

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

fn sign(a: &Args) -> Result<(), String> {
    let [manifest] = a.positional.as_slice() else {
        return Err(USAGE.into());
    };
    let manifest = PathBuf::from(manifest);
    // Exactly one: each published manifest is checked, or it is said that
    // nothing signed by this key has been published.
    if a.published.is_empty() != a.none_published {
        return Err("sign needs --published <manifest.json> (each with its .sig.lms beside it) or --none-published, not both".into());
    }
    let message = read(&manifest)?;
    let out_dir = a.out_dir.clone().unwrap_or_else(|| dir_of(&manifest));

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
    // 3. Rewind detection: every published signature by this key used a
    //    leaf below the state's next one.
    for p in &a.published {
        let body = read(p)?;
        let sp = sig_path(&dir_of(p), p, SIG_LMS);
        let q = lms::verify(&keys.lms_pub, &body, &read_sig(&sp)?).map_err(|e| {
            format!(
                "refusing to sign: the published {} does not verify with this LMS key ({e})",
                sp.display()
            )
        })?;
        if u64::from(q) >= st.next {
            return Err(format!(
                "refusing to sign: {} used LMS leaf {q}, but the state's next leaf is {}. The state was rolled back (restored, copied or edited): signing would use a one-time key twice. Never edit the state; retire this key (keygen, and a mirab release with the new keys).",
                sp.display(),
                st.next
            ));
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
    let (lms_sig, from_tree) = key.sign(q as u32, &random::<24>()?, &message)?;
    if from_tree != keys.lms_pub {
        return Err("lms.key is not the private half of lms.pub".into());
    }
    if lms::verify(&keys.lms_pub, &message, &lms_sig)? != q as u32 {
        return Err("the LMS signature names another leaf".into());
    }
    let mut ml_sig = vec![0u8; MLDSA_SIG_LEN];
    let n = ml
        .sign(&message, &mut ml_sig)
        .map_err(|_| "ML-DSA-87 signing failed")?;
    ml_sig.truncate(n);
    mldsa_verify(&keys.ml_pub, &message, &ml_sig)?;
    // 8. Only now are they written out.
    for (ext, sig) in [(SIG_LMS, &lms_sig), (SIG_MLDSA, &ml_sig)] {
        let path = sig_path(&out_dir, &manifest, ext);
        state::write_durable(&path, format!("{}\n", B64.encode(sig)).as_bytes(), true)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
            .map_err(|e| format!("{}: {e}", path.display()))?;
    }
    let left = total - q - 1;
    println!(
        "signed {} (sha256 {}): LMS leaf {q}, {left} left; ML-DSA-87",
        manifest.display(),
        sha256_hex(&message)
    );
    if left < LOW_WATER {
        eprintln!("pq-sign: warning: only {left} LMS signatures left; plan a key rotation");
    }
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
        let a = parse(rest)?;
        match cmd.as_str() {
            "keygen" => keygen(&a),
            "sign" => sign(&a),
            "verify" => verify(&a),
            "status" => status(&a),
            "version" | "--version" => {
                println!(
                    "pq-sign {} (LMS_SHA256_M24_H20 + LMOTS_SHA256_N24_W4; ML-DSA-87 by aws-lc-rs 1.19.0)",
                    env!("CARGO_PKG_VERSION")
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

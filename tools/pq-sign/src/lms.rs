// LMS (RFC 8554) with SP 800-208's SHA-256/192 parameter sets: one tree,
// LMS_SHA256_M24_H20 with LMOTS_SHA256_N24_W4. Not HSS: keys and signatures
// are RFC 8554 §5.3 / §5.4 LMS ones, with no HSS level count in front.
//
// Written from RFC 8554 (Algorithms 1-6a, Appendix A) and SP 800-208 rather
// than taken from a crate, because no Rust crate does SHA-256/192 correctly
// (docs/VM.md "Signing" has the survey): hbs-lms 0.1.1 writes the
// SHA-256/256 type codes into SHA-256/192 keys and signatures, and with aux
// data it computes a wrong public key at n = 24; RustCrypto's lms-signature
// has no SHA-256/192. So this file is checked against the official vectors
// byte for byte, keys and signatures, not only verified: RFC 9858 A.1
// (SHA-256/192) and RFC 8554 F test case 2 (SHA-256, both levels from their
// SEED and I). hbs-lms's verifier (right on those vectors) and mirab's own
// TypeScript verifier (src/isolation/lms.ts) check its signatures
// independently.
//
// Private keys use RFC 8554 Appendix A's derivation:
// x_q[i] = H(I || u32str(q) || u16str(i) || u8str(0xff) || SEED),
// so a key is just I and SEED. A signature computes the tree again (2^h
// leaves, spread over every core): nothing else is kept.
use aws_lc_rs::digest::{Context, SHA256};

const D_PBLC: [u8; 2] = [0x80, 0x80];
const D_MESG: [u8; 2] = [0x81, 0x81];
const D_LEAF: [u8; 2] = [0x82, 0x82];
const D_INTR: [u8; 2] = [0x83, 0x83];

/// An LMS + LM-OTS parameter set (RFC 8554 Tables 1-2, RFC 9858 Tables
/// 1-2, SP 800-208 Tables 2-3). n = m in every set here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Params {
    pub lms_type: u32,
    pub ots_type: u32,
    /// Hash output kept: 32 (SHA-256) or 24 (SHA-256/192).
    pub n: usize,
    pub h: u8,
    pub w: u8,
    pub p: usize,
    pub ls: u32,
}

impl Params {
    /// The SHA-256 and SHA-256/192 sets, by type codes.
    pub fn from_types(lms_type: u32, ots_type: u32) -> Option<Params> {
        let (n, h) = match lms_type {
            0x05 => (32, 5),
            0x06 => (32, 10),
            0x07 => (32, 15),
            0x08 => (32, 20),
            0x09 => (32, 25),
            0x0A => (24, 5),
            0x0B => (24, 10),
            0x0C => (24, 15),
            0x0D => (24, 20),
            0x0E => (24, 25),
            _ => return None,
        };
        let (on, w, p, ls) = match ots_type {
            0x01 => (32, 1, 265, 7),
            0x02 => (32, 2, 133, 6),
            0x03 => (32, 4, 67, 4),
            0x04 => (32, 8, 34, 0),
            0x05 => (24, 1, 200, 8),
            0x06 => (24, 2, 101, 6),
            0x07 => (24, 4, 51, 4),
            0x08 => (24, 8, 26, 0),
            _ => return None,
        };
        (on == n).then_some(Params {
            lms_type,
            ots_type,
            n,
            h,
            w,
            p,
            ls,
        })
    }

    /// LMS_SHA256_M24_H{height} with LMOTS_SHA256_N24_W4.
    pub fn sha256_192_w4(height: u8) -> Option<Params> {
        let t = match height {
            5 => 0x0A,
            10 => 0x0B,
            15 => 0x0C,
            20 => 0x0D,
            25 => 0x0E,
            _ => return None,
        };
        Params::from_types(t, 0x07)
    }

    pub const fn public_key_len(&self) -> usize {
        4 + 4 + 16 + self.n
    }
    pub const fn ots_signature_len(&self) -> usize {
        4 + self.n + self.p * self.n
    }
    pub const fn signature_len(&self) -> usize {
        4 + self.ots_signature_len() + 4 + self.h as usize * self.n
    }
    pub const fn leaves(&self) -> u64 {
        1u64 << self.h
    }
}

/// The production tree: 2^20 = 1,048,576 signatures.
pub const HEIGHT: u8 = 20;

/// SHA-256 of the concatenated parts, its first `n` bytes.
fn hash(n: usize, parts: &[&[u8]]) -> Vec<u8> {
    let mut c = Context::new(&SHA256);
    for p in parts {
        c.update(p);
    }
    c.finish().as_ref()[..n].to_vec()
}

/// RFC 8554 §3.1.3 coef(S, i, w).
fn coef(s: &[u8], i: usize, w: u8) -> u32 {
    let w = w as usize;
    let byte = u32::from(s[i * w / 8]);
    let shift = 8 - (w * (i % (8 / w)) + w);
    (byte >> shift) & ((1u32 << w) - 1)
}

/// Q || Cksm(Q) (RFC 8554 §4.4).
fn with_checksum(par: &Params, q: &[u8]) -> Vec<u8> {
    let u = 8 * par.n / par.w as usize;
    let max = (1u32 << par.w) - 1;
    let sum: u32 = (0..u).map(|i| max - coef(q, i, par.w)).sum();
    let mut out = q.to_vec();
    out.extend_from_slice(&((sum << par.ls) as u16).to_be_bytes());
    out
}

/// Chain steps from..to (RFC 8554 Algorithms 1, 3 and 4b).
fn chain(n: usize, ident: &[u8], q: u32, i: usize, tmp: &mut Vec<u8>, from: u32, to: u32) {
    for j in from..to {
        *tmp = hash(
            n,
            &[
                ident,
                &q.to_be_bytes(),
                &(i as u16).to_be_bytes(),
                &[j as u8],
                tmp,
            ],
        );
    }
}

fn be32(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(b[at..at + 4].try_into().unwrap())
}

/// One LMS private key: its parameters, I and SEED.
pub struct PrivateKey {
    pub params: Params,
    pub i: [u8; 16],
    pub seed: Vec<u8>,
}

impl PrivateKey {
    /// lms.key: u32 LMS type || u32 LM-OTS type || I (16) || SEED (n).
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut b = self.params.lms_type.to_be_bytes().to_vec();
        b.extend_from_slice(&self.params.ots_type.to_be_bytes());
        b.extend_from_slice(&self.i);
        b.extend_from_slice(&self.seed);
        b
    }

    pub fn from_bytes(b: &[u8]) -> Result<PrivateKey, String> {
        if b.len() < 24 {
            return Err("lms.key is too short".into());
        }
        let params = Params::from_types(be32(b, 0), be32(b, 4))
            .ok_or("lms.key names an LMS parameter set pq-sign doesn't know")?;
        if b.len() != 24 + params.n {
            return Err(format!(
                "lms.key is {} bytes, not {}",
                b.len(),
                24 + params.n
            ));
        }
        Ok(PrivateKey {
            params,
            i: b[8..24].try_into().unwrap(),
            seed: b[24..].to_vec(),
        })
    }

    /// x_q[i] (RFC 8554 Appendix A).
    fn x(&self, q: u32, i: usize) -> Vec<u8> {
        hash(
            self.params.n,
            &[
                &self.i,
                &q.to_be_bytes(),
                &(i as u16).to_be_bytes(),
                &[0xff],
                &self.seed,
            ],
        )
    }

    /// The leaf's LM-OTS public key K (RFC 8554 Algorithm 1).
    fn ots_public(&self, q: u32) -> Vec<u8> {
        let max = (1u32 << self.params.w) - 1;
        let mut c = Context::new(&SHA256);
        c.update(&self.i);
        c.update(&q.to_be_bytes());
        c.update(&D_PBLC);
        for i in 0..self.params.p {
            let mut tmp = self.x(q, i);
            chain(self.params.n, &self.i, q, i, &mut tmp, 0, max);
            c.update(&tmp);
        }
        c.finish().as_ref()[..self.params.n].to_vec()
    }

    /// Every node of the tree, by level: `levels[0]` the 2^h leaves (nodes
    /// 2^h ..), `levels[h]` the root T[1]. Leaves are computed on every core.
    fn tree(&self) -> Vec<Vec<Vec<u8>>> {
        let par = self.params;
        let leaves = par.leaves() as usize;
        let threads = std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(leaves);
        let per = leaves.div_ceil(threads);
        let mut level0: Vec<Vec<u8>> = Vec::with_capacity(leaves);
        std::thread::scope(|s| {
            let handles: Vec<_> = (0..threads)
                .map(|t| {
                    s.spawn(move || {
                        let hi = ((t + 1) * per).min(leaves);
                        (t * per..hi)
                            .map(|q| {
                                let r = (leaves + q) as u32;
                                let k = self.ots_public(q as u32);
                                hash(par.n, &[&self.i, &r.to_be_bytes(), &D_LEAF, &k])
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            for h in handles {
                level0.extend(h.join().expect("a leaf thread panicked"));
            }
        });
        let mut levels = vec![level0];
        for l in 0..par.h as usize {
            let below = &levels[l];
            let base = (leaves >> (l + 1)) as u32;
            let up = (0..below.len() / 2)
                .map(|k| {
                    let r = base + k as u32;
                    hash(
                        par.n,
                        &[
                            &self.i,
                            &r.to_be_bytes(),
                            &D_INTR,
                            &below[2 * k],
                            &below[2 * k + 1],
                        ],
                    )
                })
                .collect();
            levels.push(up);
        }
        levels
    }

    fn public_from_root(&self, root: &[u8]) -> Vec<u8> {
        let mut b = self.params.lms_type.to_be_bytes().to_vec();
        b.extend_from_slice(&self.params.ots_type.to_be_bytes());
        b.extend_from_slice(&self.i);
        b.extend_from_slice(root);
        b
    }

    /// lms.pub (RFC 8554 §5.3): u32 type || u32 otstype || I || T[1].
    pub fn public_key(&self) -> Vec<u8> {
        let root = &self.tree()[self.params.h as usize][0];
        self.public_from_root(root)
    }

    /// Sign `message` at leaf `q` with randomizer `c` (RFC 8554 Algorithms
    /// 3 and 5). The caller has already recorded q as used. Also returns
    /// the public key the tree gives, for the caller to compare with
    /// lms.pub.
    pub fn sign(&self, q: u32, c: &[u8], message: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        let par = self.params;
        if u64::from(q) >= par.leaves() {
            return Err(format!(
                "leaf {q} is past the last of a height-{} tree",
                par.h
            ));
        }
        if c.len() != par.n {
            return Err("the randomizer C must be n bytes".into());
        }
        let qc = with_checksum(
            &par,
            &hash(par.n, &[&self.i, &q.to_be_bytes(), &D_MESG, c, message]),
        );
        let mut sig = q.to_be_bytes().to_vec();
        sig.extend_from_slice(&par.ots_type.to_be_bytes());
        sig.extend_from_slice(c);
        for i in 0..par.p {
            let mut tmp = self.x(q, i);
            chain(par.n, &self.i, q, i, &mut tmp, 0, coef(&qc, i, par.w));
            sig.extend_from_slice(&tmp);
        }
        sig.extend_from_slice(&par.lms_type.to_be_bytes());
        let tree = self.tree();
        let mut node = q as usize;
        for level in tree.iter().take(par.h as usize) {
            sig.extend_from_slice(&level[node ^ 1]);
            node >>= 1;
        }
        if sig.len() != par.signature_len() {
            return Err("an LMS signature of the wrong length".into());
        }
        let public = self.public_from_root(&tree[par.h as usize][0]);
        Ok((sig, public))
    }
}

/// The parameters of an LMS public key, checking its length.
pub fn public_params(public: &[u8]) -> Result<Params, String> {
    if public.len() < 8 {
        return Err("too short for an LMS public key".into());
    }
    let par = Params::from_types(be32(public, 0), be32(public, 4)).ok_or_else(|| {
        format!(
            "LMS types {:#x}/{:#x} are not a known set",
            be32(public, 0),
            be32(public, 4)
        )
    })?;
    if public.len() != par.public_key_len() {
        return Err(format!(
            "this LMS public key is {} bytes, not {}",
            public.len(),
            par.public_key_len()
        ));
    }
    Ok(par)
}

/// Verify an LMS signature (RFC 8554 Algorithms 4b and 6a): q when it
/// verifies. Malformed input is an error, never a panic.
pub fn verify(public: &[u8], message: &[u8], sig: &[u8]) -> Result<u32, String> {
    let par = public_params(public)?;
    if sig.len() != par.signature_len() {
        return Err(format!(
            "an LMS signature for this key is {} bytes, this is {}",
            par.signature_len(),
            sig.len()
        ));
    }
    let n = par.n;
    let ident = &public[8..24];
    let q = be32(sig, 0);
    if be32(sig, 4) != par.ots_type || be32(sig, 4 + par.ots_signature_len()) != par.lms_type {
        return Err("the LMS signature's types are not the key's".into());
    }
    if u64::from(q) >= par.leaves() {
        return Err(format!("the LMS signature's leaf {q} is outside the tree"));
    }
    let c = &sig[8..8 + n];
    let qc = with_checksum(
        &par,
        &hash(n, &[ident, &q.to_be_bytes(), &D_MESG, c, message]),
    );
    let max = (1u32 << par.w) - 1;
    let mut k = Context::new(&SHA256);
    k.update(ident);
    k.update(&q.to_be_bytes());
    k.update(&D_PBLC);
    for i in 0..par.p {
        let at = 8 + n + i * n;
        let mut tmp = sig[at..at + n].to_vec();
        chain(n, ident, q, i, &mut tmp, coef(&qc, i, par.w), max);
        k.update(&tmp);
    }
    let kc = k.finish();
    let mut node = (par.leaves() + u64::from(q)) as u32;
    let mut tmp = hash(n, &[ident, &node.to_be_bytes(), &D_LEAF, &kc.as_ref()[..n]]);
    let path = &sig[4 + par.ots_signature_len() + 4..];
    for i in 0..par.h as usize {
        let p = &path[i * n..(i + 1) * n];
        let parent = (node / 2).to_be_bytes();
        tmp = if node % 2 == 1 {
            hash(n, &[ident, &parent, &D_INTR, p, &tmp])
        } else {
            hash(n, &[ident, &parent, &D_INTR, &tmp, p])
        };
        node /= 2;
    }
    if tmp.as_slice() == &public[24..] {
        Ok(q)
    } else {
        Err("the LMS signature does not verify".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../scripts/fixtures/lms-vectors.json");

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
    fn vector(name: &str) -> &'static str {
        let at = VECTORS.find(&format!("\"name\": \"{name}")).expect(name);
        let rest = &VECTORS[at..];
        &rest[..rest[1..].find("\"name\"").map_or(rest.len(), |e| e + 1)]
    }
    /// The `which`th value of `key` in a vector.
    fn get(v: &str, key: &str, which: usize) -> Vec<u8> {
        let pat = format!("\"{key}\": \"");
        let (at, m) = v.match_indices(&pat).nth(which).expect(key);
        let s = at + m.len();
        hex(&v[s..s + v[s..].find('"').unwrap()])
    }

    /// An HSS signature's parts: sig[0], pub[1], sig[1], ...
    fn split_hss(sig: &[u8], top: Params) -> Vec<Vec<u8>> {
        let levels = be32(sig, 0) as usize + 1;
        let mut at = 4;
        let mut par = top;
        let mut out = vec![];
        for l in 0..levels {
            out.push(sig[at..at + par.signature_len()].to_vec());
            at += par.signature_len();
            if l + 1 < levels {
                par = Params::from_types(be32(sig, at), be32(sig, at + 4)).unwrap();
                out.push(sig[at..at + par.public_key_len()].to_vec());
                at += par.public_key_len();
            }
        }
        assert_eq!(at, sig.len());
        out
    }

    #[test]
    fn sizes_are_sp_800_208s() {
        let p = Params::sha256_192_w4(20).unwrap();
        assert_eq!((p.lms_type, p.ots_type), (0x0D, 0x07));
        assert_eq!((p.n, p.p, p.ls), (24, 51, 4));
        assert_eq!(p.signature_len(), 1740);
        assert_eq!(p.public_key_len(), 48);
        assert_eq!(p.leaves(), 1 << 20);
    }

    // RFC 9858 A.1: LMS_SHA256_M24_H5 / LMOTS_SHA256_N24_W8, one level.
    // A key from its SEED and I gives its public key, and signing its
    // message at its q with its C gives its signature, byte for byte.
    #[test]
    fn rfc9858_sha256_192_key_and_signature_match() {
        let v = vector("RFC 9858 Appendix A.1");
        let (hss_pub, hss_sig, msg) = (
            get(v, "hssPublic", 0),
            get(v, "hssSignature", 0),
            get(v, "message", 0),
        );
        let public = &hss_pub[4..];
        let par = public_params(public).unwrap();
        assert_eq!((par.n, par.h, par.w), (24, 5, 8));
        let key = PrivateKey {
            params: par,
            i: get(v, "i", 0).try_into().unwrap(),
            seed: get(v, "seed", 0),
        };
        assert_eq!(key.public_key(), public);
        let parts = split_hss(&hss_sig, par);
        let lms_sig = &parts[0];
        let q = be32(lms_sig, 0);
        let (sig, from_tree) = key.sign(q, &lms_sig[8..8 + 24], &msg).unwrap();
        assert_eq!(&sig, lms_sig);
        assert_eq!(from_tree, public);
        assert_eq!(verify(public, &msg, lms_sig), Ok(q));
        let mut bad = msg.clone();
        bad[3] ^= 1;
        assert!(verify(public, &bad, lms_sig).is_err());
    }

    // RFC 8554 F test case 2 (SHA-256, two levels, both keys given): both
    // levels' public keys and both signatures, byte for byte.
    #[test]
    fn rfc8554_test_case_2_keys_and_signatures_match() {
        let v = vector("RFC 8554 Appendix F, Test Case 2");
        let (hss_pub, hss_sig, msg) = (
            get(v, "hssPublic", 0),
            get(v, "hssSignature", 0),
            get(v, "message", 0),
        );
        let top = public_params(&hss_pub[4..]).unwrap();
        let parts = split_hss(&hss_sig, top);
        let keys: Vec<PrivateKey> = (0..2)
            .map(|l| PrivateKey {
                params: public_params(if l == 0 { &hss_pub[4..] } else { &parts[1] }).unwrap(),
                i: get(v, "i", l).try_into().unwrap(),
                seed: get(v, "seed", l),
            })
            .collect();
        assert_eq!(keys[0].public_key(), hss_pub[4..]);
        assert_eq!(keys[1].public_key(), parts[1]);
        // The top signs the bottom's public key; the bottom, the message.
        for (key, sig, signed) in [
            (&keys[0], &parts[0], &parts[1]),
            (&keys[1], &parts[2], &msg),
        ] {
            let n = key.params.n;
            let (mine, _) = key.sign(be32(sig, 0), &sig[8..8 + n], signed).unwrap();
            assert_eq!(&mine, sig);
        }
        assert!(verify(&hss_pub[4..], &parts[1], &parts[0]).is_ok());
        assert!(verify(&parts[1], &msg, &parts[2]).is_ok());
    }

    // The production set, n = 24 with W4, which no official vector
    // exercises: two vectors made by hbs-lms 0.1.1 (another implementation;
    // examples/hbs_lms_vector.rs). Our key from their SEED and I gives their
    // public key, and our signature at their leaf with their C gives theirs.
    #[test]
    fn hbs_lms_production_set_vectors_match_byte_for_byte() {
        for name in [
            "hbs-lms 0.1.1, LMS_SHA256_M24_H5 / LMOTS_SHA256_N24_W4, leaf 0",
            "hbs-lms 0.1.1, LMS_SHA256_M24_H5 / LMOTS_SHA256_N24_W4, leaf 21",
        ] {
            let v = vector(name);
            let (hss_pub, hss_sig, msg) = (
                get(v, "hssPublic", 0),
                get(v, "hssSignature", 0),
                get(v, "message", 0),
            );
            let public = &hss_pub[4..];
            let par = public_params(public).unwrap();
            assert_eq!(par, Params::sha256_192_w4(5).unwrap());
            let key = PrivateKey {
                params: par,
                i: get(v, "i", 0).try_into().unwrap(),
                seed: get(v, "seed", 0),
            };
            assert_eq!(key.public_key(), public, "{name}");
            let sig = &hss_sig[4..];
            let q = be32(sig, 0);
            let (mine, _) = key.sign(q, &sig[8..8 + 24], &msg).unwrap();
            assert_eq!(mine, sig, "{name}");
            assert_eq!(verify(public, &msg, sig), Ok(q));
        }
    }

    // RFC 8554 F test case 1: verify only (no private key is given).
    #[test]
    fn rfc8554_test_case_1_verifies() {
        let v = vector("RFC 8554 Appendix F, Test Case 1");
        let (hss_pub, hss_sig, msg) = (
            get(v, "hssPublic", 0),
            get(v, "hssSignature", 0),
            get(v, "message", 0),
        );
        let parts = split_hss(&hss_sig, public_params(&hss_pub[4..]).unwrap());
        assert!(verify(&hss_pub[4..], &parts[1], &parts[0]).is_ok());
        assert!(verify(&parts[1], &msg, &parts[2]).is_ok());
        assert!(verify(&parts[1], &msg[1..], &parts[2]).is_err());
    }

    // hbs-lms's verifier is right on RFC 9858's SHA-256/192 vector given its
    // own type codes (LMS_SHA256_M24_H5 -> 5, W4 -> 3): a second,
    // independent check of our signatures.
    #[test]
    fn hbs_lms_verifies_our_sha256_192_signatures() {
        use hbs_lms::Sha256_192;
        let v = vector("RFC 9858 Appendix A.1");
        let mut hp = get(v, "hssPublic", 0);
        hp[4..8].copy_from_slice(&5u32.to_be_bytes());
        hp[8..12].copy_from_slice(&4u32.to_be_bytes());
        let mut hs = get(v, "hssSignature", 0);
        hs[8..12].copy_from_slice(&4u32.to_be_bytes());
        let lt = 4 + 4 + 4 + 24 + 26 * 24;
        hs[lt..lt + 4].copy_from_slice(&5u32.to_be_bytes());
        assert!(hbs_lms::verify::<Sha256_192>(&get(v, "message", 0), &hs, &hp).is_ok());

        let key = PrivateKey {
            params: Params::sha256_192_w4(5).unwrap(),
            i: [9; 16],
            seed: vec![3; 24],
        };
        let public = key.public_key();
        for q in [0u32, 1, 17, 31] {
            let (sig, _) = key
                .sign(q, &[q as u8; 24], b"mirab-guest manifest")
                .unwrap();
            assert_eq!(verify(&public, b"mirab-guest manifest", &sig), Ok(q));
            let mut hp = vec![0, 0, 0, 1];
            hp.extend_from_slice(&public);
            hp[4..8].copy_from_slice(&5u32.to_be_bytes());
            hp[8..12].copy_from_slice(&3u32.to_be_bytes());
            let mut hs = vec![0, 0, 0, 0];
            hs.extend_from_slice(&sig);
            hs[8..12].copy_from_slice(&3u32.to_be_bytes());
            let lt = 4 + 4 + key.params.ots_signature_len();
            hs[lt..lt + 4].copy_from_slice(&5u32.to_be_bytes());
            assert!(hbs_lms::verify::<Sha256_192>(b"mirab-guest manifest", &hs, &hp).is_ok());
            assert!(hbs_lms::verify::<Sha256_192>(b"mirab-guest manifesT", &hs, &hp).is_err());
        }
        assert!(key.sign(32, &[0; 24], b"x").is_err());
    }

    #[test]
    fn verify_refuses_malformed_input() {
        let key = PrivateKey {
            params: Params::sha256_192_w4(5).unwrap(),
            i: [1; 16],
            seed: vec![2; 24],
        };
        let (sig, public) = key.sign(4, &[5; 24], b"m").unwrap();
        assert_eq!(verify(&public, b"m", &sig), Ok(4));
        assert!(verify(&public, b"m", &sig[..sig.len() - 1]).is_err());
        assert!(verify(&public[..47], b"m", &sig).is_err());
        let mut s = sig.clone();
        s[3] = 32; // a leaf outside the tree
        assert!(verify(&public, b"m", &s).is_err());
        let mut s = sig.clone();
        s[7] = 8; // another LM-OTS type
        assert!(verify(&public, b"m", &s).is_err());
        let mut s = sig.clone();
        s[3] = 5; // another leaf
        assert!(verify(&public, b"m", &s).is_err());
        let mut p = public.clone();
        p[30] ^= 1;
        assert!(verify(&p, b"m", &sig).is_err());
        let back = PrivateKey::from_bytes(&key.to_bytes()).unwrap();
        assert_eq!(back.public_key(), public);
    }
}

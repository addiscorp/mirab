// An LMS test vector for the production parameter set, made by another
// implementation: hbs-lms 0.1.1 (Fraunhofer AISEC), LMS_SHA256_M24_H5 with
// LMOTS_SHA256_N24_W4. The official vectors never exercise n = 24 with W4
// (RFC 9858 A.1 is W8; RFC 8554's W4 is n = 32), so this one is committed in
// scripts/fixtures/lms-vectors.json and both of our implementations
// (tools/pq-sign/src/lms.rs, src/isolation/lms.ts) must reproduce it byte
// for byte from its SEED and I.
//
//   cargo run --example hbs_lms_vector     prints the vectors as JSON
//
// hbs-lms writes SHA-256/256 type codes into SHA-256/192 keys and signatures
// (docs/VM.md "Signing mirab-guest"); they are not hashed anywhere in LMS,
// so they are replaced here with SP 800-208's (H5 0x0A, W4 0x07). hbs-lms
// derives the tree's SEED and I from its top seed (hash-sigs' TOPSEED
// derivation, reproduced below); I is checked against its public key.
use aws_lc_rs::digest::{SHA256, digest};
use hbs_lms::{HssParameter, LmotsAlgorithm, LmsAlgorithm, Seed, Sha256_192};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn h24(b: &[u8]) -> Vec<u8> {
    digest(&SHA256, b).as_ref()[..24].to_vec()
}

fn main() {
    let top: Vec<u8> = (0x40u8..0x58).collect();
    let mut seed = Seed::<Sha256_192>::default();
    seed.as_mut_slice().copy_from_slice(&top);
    let params = [HssParameter::<Sha256_192>::new(
        LmotsAlgorithm::LmotsW4,
        LmsAlgorithm::LmsH5,
    )];
    let (signing, verifying) = hbs_lms::keygen::<Sha256_192>(&params, &seed, None).unwrap();
    // hash-sigs TOPSEED: D_TOPSEED = 0xfefe at 20, which at 22, seed at 23.
    let mut pre = [0u8; 55];
    pre[20] = 0xfe;
    pre[21] = 0xfe;
    pre[23..47].copy_from_slice(&top);
    let post = h24(&pre);
    pre[23..47].copy_from_slice(&post);
    pre[22] = 1;
    let lms_seed = h24(&pre);
    pre[22] = 2;
    let lms_i = digest(&SHA256, &pre).as_ref()[..16].to_vec();
    let mut public = verifying.as_slice()[4..].to_vec();
    assert_eq!(&public[8..24], lms_i.as_slice(), "the I derivation");
    assert_eq!(&public[..8], &[0, 0, 0, 5, 0, 0, 0, 3]);
    public[3] = 0x0a;
    public[7] = 0x07;
    let mut out = vec![];
    for q in [0u64, 21] {
        let message =
            format!("mirab-guest: an LMS_SHA256_M24_H5/LMOTS_SHA256_N24_W4 vector, leaf {q}\n");
        let mut key = signing.as_slice().to_vec();
        key[..8].copy_from_slice(&q.to_be_bytes());
        let sig =
            hbs_lms::sign::<Sha256_192>(message.as_bytes(), &key, &mut |_| Ok(()), None).unwrap();
        let mut s = sig.as_ref()[4..].to_vec();
        assert_eq!(&s[..8], &[0, 0, 0, q as u8, 0, 0, 0, 3]);
        s[7] = 0x07;
        let lms_at = 4 + 4 + 24 + 51 * 24;
        assert_eq!(&s[lms_at..lms_at + 4], &[0, 0, 0, 5]);
        s[lms_at + 3] = 0x0a;
        out.push(format!(
            "    {{\n      \"name\": \"hbs-lms 0.1.1, LMS_SHA256_M24_H5 / LMOTS_SHA256_N24_W4, leaf {q}\",\n      \"hssPublic\": \"00000001{}\",\n      \"message\": \"{}\",\n      \"hssSignature\": \"00000000{}\",\n      \"levels\": [\n        {{\n          \"seed\": \"{}\",\n          \"i\": \"{}\"\n        }}\n      ]\n    }}",
            hex(&public),
            hex(message.as_bytes()),
            hex(&s),
            hex(&lms_seed),
            hex(&lms_i)
        ));
    }
    println!("[\n{}\n]", out.join(",\n"));
}

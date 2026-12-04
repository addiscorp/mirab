// mirab's LMS verifier against the official test vectors (RFC 8554 Appendix
// F, RFC 9858 Appendix A.1 for SHA-256/192), against signatures the signer
// made (tools/pq-sign, a real H20 key: scripts/fixtures/pq-sign-h20), and
// the test signer in scripts/fixtures/pq-keys.ts against the same vectors,
// byte for byte.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { LmsTestKey } from '../../scripts/fixtures/pq-keys'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import {
  lmsParams,
  lmsPublicKeyParams,
  lmsSignatureProblem,
  lmsSignatureLength,
  verifyLms,
  type LmsParams,
} from './lms'
import {
  GUEST_SIGNATURES,
  guestLmsLeaf,
  verifyGuestSignatures,
  type GuestPublicKeys,
} from './guest-image'

const fixtures = resolve(import.meta.dir, '../../scripts/fixtures')
const vectors = JSON.parse(
  readFileSync(join(fixtures, 'lms-vectors.json'), 'utf8'),
).vectors as {
  name: string
  hssPublic: string
  message: string
  hssSignature: string
  levels?: { seed: string; i: string }[]
}[]
const hex = (s: string) => Buffer.from(s, 'hex')

/** An HSS signature's parts: sig[0], pub[1], sig[1], ... */
function splitHss(sig: Buffer, top: LmsParams): Buffer[] {
  const levels = sig.readUInt32BE(0) + 1
  const out: Buffer[] = []
  let at = 4,
    p = top
  for (let l = 0; l < levels; l++) {
    out.push(sig.subarray(at, at + lmsSignatureLength(p)))
    at += lmsSignatureLength(p)
    if (l + 1 < levels) {
      p = lmsParams(sig.readUInt32BE(at), sig.readUInt32BE(at + 4))!
      const len = 4 + 4 + 16 + p.n
      out.push(sig.subarray(at, at + len))
      at += len
    }
  }
  expect(at).toBe(sig.length)
  return out
}

describe('LMS verification, official vectors', () => {
  for (const v of vectors)
    test(`${v.name}: every level verifies, and a changed byte anywhere refuses`, () => {
      const pub = hex(v.hssPublic).subarray(4)
      const msg = hex(v.message)
      const top = lmsPublicKeyParams(pub)!
      expect(top).toBeDefined()
      const parts = splitHss(hex(v.hssSignature), top)
      // HSS: each level signs the next's public key; the last, the message.
      const chain: [Buffer, Buffer, Buffer][] = []
      let key: Buffer = pub
      for (let i = 0; i < parts.length; i += 2) {
        const signed = i + 1 < parts.length ? parts[i + 1]! : msg
        chain.push([key, signed, parts[i]!])
        key = parts[i + 1]!
      }
      for (const [k, m, s] of chain) {
        const q = verifyLms(k, m, s)
        expect(q).toBe(s.readUInt32BE(0))
        // The message, the signature (C, a chain value, the path) and the
        // key: one bit each.
        for (const [what, at] of [
          ['message', 0],
          ['C', 8],
          ['y[0]', 8 + 32],
          ['path', s.length - 1],
        ] as const) {
          const mm = Buffer.from(m),
            ss = Buffer.from(s)
          if (what === 'message') mm[at] ^= 1
          else ss[at] ^= 1
          expect(verifyLms(k, mm, ss), what).toBeUndefined()
        }
        const kk = Buffer.from(k)
        kk[kk.length - 1] ^= 1
        expect(verifyLms(kk, m, s)).toBeUndefined()
      }
    })

  test('the test signer reproduces the vectors byte for byte (keys and signatures)', () => {
    for (const v of vectors.filter((v) => v.levels)) {
      const pub = hex(v.hssPublic).subarray(4)
      const parts = splitHss(hex(v.hssSignature), lmsPublicKeyParams(pub)!)
      const pubs = [pub, ...parts.filter((_, i) => i % 2 === 1)]
      const sigs = parts.filter((_, i) => i % 2 === 0)
      v.levels!.forEach((l, i) => {
        const params = lmsPublicKeyParams(pubs[i]!)!
        const key = new LmsTestKey(params, hex(l.i), hex(l.seed))
        expect(key.publicKey().equals(pubs[i]!)).toBe(true)
        const sig = sigs[i]!
        const signed = i + 1 < pubs.length ? pubs[i + 1]! : hex(v.message)
        const c = sig.subarray(8, 8 + params.n)
        expect(key.sign(sig.readUInt32BE(0), signed, c).equals(sig)).toBe(true)
      })
    }
  })

  test('malformed keys and signatures are refused, never a throw', () => {
    const v = vectors.find((v) => v.name.startsWith('RFC 9858'))!
    const pub = hex(v.hssPublic).subarray(4)
    const sig = hex(v.hssSignature).subarray(4)
    const msg = hex(v.message)
    expect(verifyLms(pub, msg, sig)).toBe(5)
    for (const [k, s] of [
      [pub.subarray(0, 47), sig],
      [pub, sig.subarray(0, sig.length - 1)],
      [pub, Buffer.concat([sig, Buffer.alloc(1)])],
      [Buffer.alloc(0), sig],
      [pub, Buffer.alloc(0)],
    ])
      expect(verifyLms(k!, msg, s!)).toBeUndefined()
    // q outside the tree (H5: 32 leaves), another LM-OTS type, another leaf.
    for (const [at, value] of [
      [3, 32],
      [7, 7],
      [3, 6],
    ]) {
      const s = Buffer.from(sig)
      s[at!] = value!
      expect(verifyLms(pub, msg, s)).toBeUndefined()
    }
  })
})

describe('LMS verification: the shape checks, before any hash (RFC 8554 Alg. 6a)', () => {
  const v = vectors.find((v) => v.name.endsWith('leaf 21'))!
  const pub = hex(v.hssPublic).subarray(4)
  const sig = hex(v.hssSignature).subarray(4)
  const msg = hex(v.message)
  const p = lmsPublicKeyParams(pub)!
  const lmsTypeAt = 4 + 4 + p.n + p.p * p.n
  const with32 = (b: Buffer, at: number, v: number) => {
    const c = Buffer.from(b)
    c.writeUInt32BE(v, at)
    return c
  }

  test('a production-set signature (hbs-lms) verifies, and has no problem', () => {
    expect(lmsSignatureProblem(pub, sig)).toBeUndefined()
    expect(verifyLms(pub, msg, sig)).toBe(21)
  })

  test('q outside the tree is refused for that', () => {
    for (const q of [32, 2 ** 31, 2 ** 32 - 1]) {
      const s = with32(sig, 0, q)
      expect(lmsSignatureProblem(pub, s)).toBe(
        "the signature's leaf q is outside the tree",
      )
      expect(verifyLms(pub, msg, s)).toBeUndefined()
    }
  })

  test("the trailing LMS type must be the key's (it is not hashed: without this check, it would verify)", () => {
    for (const t of [0x0b, 0x0d, 0x05]) {
      const s = with32(sig, lmsTypeAt, t)
      expect(lmsSignatureProblem(pub, s)).toBe(
        "the signature's LMS type is not the key's",
      )
      expect(verifyLms(pub, msg, s)).toBeUndefined()
    }
  })

  test("the LM-OTS type must be the key's", () => {
    const s = with32(sig, 4, 0x08)
    expect(lmsSignatureProblem(pub, s)).toBe(
      "the signature's LM-OTS type is not the key's",
    )
    expect(verifyLms(pub, msg, s)).toBeUndefined()
  })

  test('a public key of the wrong length is refused for that', () => {
    for (const k of [
      pub.subarray(0, 47),
      Buffer.concat([pub, Buffer.alloc(1)]),
    ]) {
      expect(lmsSignatureProblem(k, sig)).toMatch(
        /^the public key is (47|49) bytes, not 48$/,
      )
      expect(verifyLms(k, msg, sig)).toBeUndefined()
    }
    expect(lmsSignatureProblem(pub.subarray(0, 4), sig)).toBe(
      'the public key is too short',
    )
    expect(lmsSignatureProblem(with32(pub, 0, 0x99), sig)).toBe(
      'the public key names no known parameter set',
    )
  })

  test('a signature of the wrong length is refused for that', () => {
    expect(lmsSignatureProblem(pub, sig.subarray(1))).toMatch(
      /^the signature is 1379 bytes, not 1380$/,
    )
  })
})

describe('signatures made by tools/pq-sign (H20 key, LMS and ML-DSA-87)', () => {
  // From the dry run: `pq-sign keygen` into .tmp (keys since deleted), then
  // `pq-sign sign` of a real mirab-guest manifest. The public keys and the
  // two signature files are kept here.
  const dir = join(fixtures, 'pq-sign-h20')
  const keys = JSON.parse(
    readFileSync(join(dir, 'keys.json'), 'utf8'),
  ) as GuestPublicKeys
  const manifest = readFileSync(join(dir, 'manifest.json'))
  const sigs = {
    lms: readFileSync(join(dir, GUEST_SIGNATURES.lms), 'utf8'),
    mldsa87: readFileSync(join(dir, GUEST_SIGNATURES.mldsa87), 'utf8'),
  }

  test("mirab's check takes both; the LMS key is LMS_SHA256_M24_H20 / N24_W4 and the leaf is pq-sign's", () => {
    const p = lmsPublicKeyParams(Buffer.from(keys.lms, 'base64'))!
    expect(p).toMatchObject({
      lmsType: 0x0d,
      otsType: 0x07,
      n: 24,
      h: 20,
      w: 4,
      p: 51,
    })
    expect(Buffer.from(sigs.lms, 'base64').length).toBe(1740)
    expect(Buffer.from(sigs.mldsa87, 'base64').length).toBe(4627)
    expect(verifyGuestSignatures(manifest, sigs, keys)).toBeUndefined()
    expect(guestLmsLeaf(manifest, sigs.lms, keys)).toBe(0)
    const changed = Buffer.from(manifest)
    changed[10] ^= 1
    expect(verifyGuestSignatures(changed, sigs, keys)).toMatch(
      /LMS signature does not verify/,
    )
    expect(
      ml_dsa87.verify(
        Buffer.from(sigs.mldsa87, 'base64'),
        changed,
        Buffer.from(keys.mldsa87, 'base64'),
      ),
    ).toBe(false)
  })
})

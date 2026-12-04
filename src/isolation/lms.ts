// LMS signature verification (RFC 8554 Algorithms 4b and 6a) for the
// SHA-256 and SHA-256/192 parameter sets (RFC 8554 Tables 1-2; SP 800-208
// and RFC 9858 for SHA-256/192). Verification only: it holds no secret and
// is a few dozen hashes per chain. mirab-guest manifests are signed with
// LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4 (guest-image.ts GUEST_LMS_TYPES);
// the other sets are here for the official test vectors (lms.test.ts:
// RFC 8554 Appendix F, RFC 9858 Appendix A.1). The signer is tools/pq-sign
// (Rust), written separately; each checks the other's output.
import { createHash } from 'node:crypto'

/** An LMS + LM-OTS parameter set. n = m in every set here. */
export interface LmsParams {
  lmsType: number
  otsType: number
  /** Bytes of SHA-256 kept: 32, or 24 for SHA-256/192. */
  n: number
  h: number
  w: number
  p: number
  ls: number
}

const LMS: Record<number, [n: number, h: number]> = {
  0x05: [32, 5],
  0x06: [32, 10],
  0x07: [32, 15],
  0x08: [32, 20],
  0x09: [32, 25],
  0x0a: [24, 5],
  0x0b: [24, 10],
  0x0c: [24, 15],
  0x0d: [24, 20],
  0x0e: [24, 25],
}
const OTS: Record<number, [n: number, w: number, p: number, ls: number]> = {
  0x01: [32, 1, 265, 7],
  0x02: [32, 2, 133, 6],
  0x03: [32, 4, 67, 4],
  0x04: [32, 8, 34, 0],
  0x05: [24, 1, 200, 8],
  0x06: [24, 2, 101, 6],
  0x07: [24, 4, 51, 4],
  0x08: [24, 8, 26, 0],
}

export function lmsParams(
  lmsType: number,
  otsType: number,
): LmsParams | undefined {
  const l = LMS[lmsType],
    o = OTS[otsType]
  if (!l || !o || l[0] !== o[0]) return undefined
  return { lmsType, otsType, n: l[0], h: l[1], w: o[1], p: o[2], ls: o[3] }
}

export const lmsPublicKeyLength = (p: LmsParams) => 4 + 4 + 16 + p.n
const otsSignatureLength = (p: LmsParams) => 4 + p.n + p.p * p.n
export const lmsSignatureLength = (p: LmsParams) =>
  4 + otsSignatureLength(p) + 4 + p.h * p.n

const D_PBLC = [0x80, 0x80]
const D_MESG = [0x81, 0x81]
const D_LEAF = [0x82, 0x82]
const D_INTR = [0x83, 0x83]

const u32 = (v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v >>> 0)
  return b
}
const u16 = (v: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(v)
  return b
}

function hash(n: number, parts: (Uint8Array | number[])[]): Buffer {
  const h = createHash('sha256')
  for (const p of parts) h.update(p instanceof Uint8Array ? p : Buffer.from(p))
  return h.digest().subarray(0, n)
}

/** RFC 8554 §3.1.3 coef(S, i, w). */
function coef(s: Uint8Array, i: number, w: number): number {
  const byte = s[Math.floor((i * w) / 8)]!
  const shift = 8 - (w * (i % (8 / w)) + w)
  return (byte >> shift) & ((1 << w) - 1)
}

/** Q || Cksm(Q) (RFC 8554 §4.4). */
function withChecksum(p: LmsParams, q: Uint8Array): Buffer {
  const u = (8 * p.n) / p.w
  const max = (1 << p.w) - 1
  let sum = 0
  for (let i = 0; i < u; i++) sum += max - coef(q, i, p.w)
  return Buffer.concat([q, u16((sum << p.ls) & 0xffff)])
}

/** The parameter set an LMS public key (RFC 8554 §5.3) names, when it is
 *  a known one and the key has its length. */
export function lmsPublicKeyParams(pub: Uint8Array): LmsParams | undefined {
  return lmsKeyAndParams(pub).params
}

function lmsKeyAndParams(pub: Uint8Array): {
  params?: LmsParams
  problem?: string
} {
  if (pub.length < 8) return { problem: 'the public key is too short' }
  const b = Buffer.from(pub)
  const p = lmsParams(b.readUInt32BE(0), b.readUInt32BE(4))
  if (!p) return { problem: 'the public key names no known parameter set' }
  if (pub.length !== lmsPublicKeyLength(p))
    return {
      problem: `the public key is ${pub.length} bytes, not ${lmsPublicKeyLength(p)}`,
    }
  return { params: p }
}

/**
 * Why `signature` can't be an LMS signature under `publicKey`, before any
 * hash is computed (RFC 8554 Algorithm 6a's checks, and 4b's): undefined
 * when its shape is right. verifyLms refuses on any of these.
 */
export function lmsSignatureProblem(
  publicKey: Uint8Array,
  signature: Uint8Array,
): string | undefined {
  const { params: p, problem } = lmsKeyAndParams(publicKey)
  if (!p) return problem
  if (signature.length !== lmsSignatureLength(p))
    return `the signature is ${signature.length} bytes, not ${lmsSignatureLength(p)}`
  const sig = Buffer.from(signature)
  if (sig.readUInt32BE(4) !== p.otsType)
    return "the signature's LM-OTS type is not the key's"
  if (sig.readUInt32BE(4 + otsSignatureLength(p)) !== p.lmsType)
    return "the signature's LMS type is not the key's"
  if (sig.readUInt32BE(0) >= 2 ** p.h)
    return "the signature's leaf q is outside the tree"
  return undefined
}

/**
 * Verify an LMS signature (RFC 8554 §5.4) of `message` under `publicKey`:
 * the leaf index q it used when it verifies, otherwise undefined. Any
 * malformed key or signature is undefined, never a throw.
 */
export function verifyLms(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): number | undefined {
  if (lmsSignatureProblem(publicKey, signature)) return undefined
  const p = lmsPublicKeyParams(publicKey)!
  const pub = Buffer.from(publicKey)
  const sig = Buffer.from(signature)
  const { n } = p
  const ident = pub.subarray(8, 24)
  const q = sig.readUInt32BE(0)
  const c = sig.subarray(8, 8 + n)
  const qc = withChecksum(p, hash(n, [ident, u32(q), D_MESG, c, message]))
  const max = (1 << p.w) - 1
  const k = createHash('sha256')
    .update(ident)
    .update(u32(q))
    .update(Buffer.from(D_PBLC))
  for (let i = 0; i < p.p; i++) {
    let tmp: Buffer = sig.subarray(8 + n + i * n, 8 + n + (i + 1) * n)
    for (let j = coef(qc, i, p.w); j < max; j++)
      tmp = hash(n, [ident, u32(q), u16(i), [j], tmp])
    k.update(tmp)
  }
  const kc = k.digest().subarray(0, n)
  let node = 2 ** p.h + q
  let tmp = hash(n, [ident, u32(node), D_LEAF, kc])
  const path = sig.subarray(4 + otsSignatureLength(p) + 4)
  for (let i = 0; i < p.h; i++) {
    const sib = path.subarray(i * n, (i + 1) * n)
    const parent = u32(Math.floor(node / 2))
    tmp =
      node % 2 === 1
        ? hash(n, [ident, parent, D_INTR, sib, tmp])
        : hash(n, [ident, parent, D_INTR, tmp, sib])
    node = Math.floor(node / 2)
  }
  return tmp.equals(pub.subarray(24)) ? q : undefined
}

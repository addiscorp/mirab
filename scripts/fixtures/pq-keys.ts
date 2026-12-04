// Throwaway mirab-guest keys for tests: an LMS key and an ML-DSA-87 key made
// per test run (never the signer's), and a signer that writes both signature
// files as tools/pq-sign does (base64 of the raw signature, one line).
//
// The LMS signer here is test-only: a small tree (H5, 32 leaves, the
// SHA-256/192 W4 set mirab uses, at a height mirab's tests pass explicitly)
// and no state. lms.test.ts checks it against RFC 9858's and RFC 8554's
// vectors byte for byte, as tools/pq-sign's own tests check pq-sign.
import { createHash, randomBytes } from 'node:crypto'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import type {
  GuestPublicKeys,
  GuestSignatureKind,
} from '../../src/isolation/guest-image'
import { lmsParams, type LmsParams } from '../../src/isolation/lms'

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
const H = (n: number, parts: (Uint8Array | number[])[]) => {
  const h = createHash('sha256')
  for (const p of parts) h.update(p instanceof Uint8Array ? p : Buffer.from(p))
  return h.digest().subarray(0, n)
}
const coef = (s: Uint8Array, i: number, w: number) =>
  (s[Math.floor((i * w) / 8)]! >> (8 - (w * (i % (8 / w)) + w))) &
  ((1 << w) - 1)

/** An LMS private key: RFC 8554 Appendix A's derivation from I and SEED. */
export class LmsTestKey {
  constructor(
    readonly params: LmsParams,
    readonly i: Buffer,
    readonly seed: Buffer,
  ) {}

  private x(q: number, i: number) {
    return H(this.params.n, [this.i, u32(q), u16(i), [0xff], this.seed])
  }
  private chain(q: number, i: number, tmp: Buffer, from: number, to: number) {
    for (let j = from; j < to; j++)
      tmp = H(this.params.n, [this.i, u32(q), u16(i), [j], tmp])
    return tmp
  }
  private leaf(q: number) {
    const { n, p, w, h } = this.params
    const k = createHash('sha256')
      .update(this.i)
      .update(u32(q))
      .update(Buffer.from([0x80, 0x80]))
    for (let i = 0; i < p; i++)
      k.update(this.chain(q, i, this.x(q, i), 0, (1 << w) - 1))
    return H(n, [
      this.i,
      u32(2 ** h + q),
      [0x82, 0x82],
      k.digest().subarray(0, n),
    ])
  }
  private memo: Buffer[][] | undefined
  /** levels[0]: the leaves; levels[h]: [root]. */
  private tree() {
    if (this.memo) return this.memo
    const { n, h } = this.params
    const levels: Buffer[][] = [
      Array.from({ length: 2 ** h }, (_, q) => this.leaf(q)),
    ]
    for (let l = 0; l < h; l++) {
      const below = levels[l]!
      const base = 2 ** (h - l - 1)
      levels.push(
        Array.from({ length: below.length / 2 }, (_, k) =>
          H(n, [
            this.i,
            u32(base + k),
            [0x83, 0x83],
            below[2 * k]!,
            below[2 * k + 1]!,
          ]),
        ),
      )
    }
    return (this.memo = levels)
  }
  publicKey(): Buffer {
    const root = this.tree()[this.params.h]![0]!
    return Buffer.concat([
      u32(this.params.lmsType),
      u32(this.params.otsType),
      this.i,
      root,
    ])
  }
  /** RFC 8554 Algorithms 3 and 5 at leaf `q` with randomizer `c`. */
  sign(q: number, message: Uint8Array, c: Buffer = randomBytes(this.params.n)) {
    const { n, p, w, h, ls } = this.params
    const qh = H(n, [this.i, u32(q), [0x81, 0x81], c, message])
    let sum = 0
    for (let i = 0; i < (8 * n) / w; i++) sum += (1 << w) - 1 - coef(qh, i, w)
    const qc = Buffer.concat([qh, u16((sum << ls) & 0xffff)])
    const parts: Buffer[] = [u32(q), u32(this.params.otsType), c]
    for (let i = 0; i < p; i++)
      parts.push(this.chain(q, i, this.x(q, i), 0, coef(qc, i, w)))
    parts.push(u32(this.params.lmsType))
    const tree = this.tree()
    let node = q
    for (let l = 0; l < h; l++) {
      parts.push(tree[l]![node ^ 1]!)
      node >>= 1
    }
    return Buffer.concat(parts)
  }
}

export interface PqTestKeys {
  publicKeys: GuestPublicKeys
  /** Both signature files' text for `bytes`, as pq-sign writes them. */
  sign(bytes: Uint8Array): Record<GuestSignatureKind, string>
}

/** A throwaway LMS key, LMS_SHA256_M24_H10 / LMOTS_SHA256_N24_W4: the
 *  set mirab-guest uses, on a 1024-leaf tree (a test file signs a few
 *  hundred manifests at most). */
export const throwawayLmsKey = () =>
  new LmsTestKey(lmsParams(0x0b, 0x07)!, randomBytes(16), randomBytes(24))

/** New throwaway mirab-guest keys, and a signer that uses each LMS leaf once
 *  (1024 signatures; more is a test bug, and throws). */
export function throwawayKeys(): PqTestKeys {
  const lms = throwawayLmsKey()
  const ml = ml_dsa87.keygen(randomBytes(32))
  let q = 0
  const line = (b: Uint8Array) => Buffer.from(b).toString('base64') + '\n'
  return {
    publicKeys: {
      lms: lms.publicKey().toString('base64'),
      mldsa87: Buffer.from(ml.publicKey).toString('base64'),
    },
    sign(bytes) {
      if (q >= 2 ** lms.params.h)
        throw new Error('throwawayKeys: the LMS test key is used up')
      return {
        lms: line(lms.sign(q++, bytes)),
        mldsa87: line(ml_dsa87.sign(bytes, ml.secretKey)),
      }
    },
  }
}

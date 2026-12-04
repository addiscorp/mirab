// The keys this mirab ships with are the ones pq-sign keygen made on our
// signer: one LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4 key (2^20
// signatures) and one ML-DSA-87 key. Until they are in guest-keys.ts this
// fails, so no release goes out that would refuse every image.
import { expect, test } from 'bun:test'
import { GUEST_PUBLIC_KEYS } from './guest-keys'
import {
  GUEST_LMS_TYPES,
  guestKeyFingerprints,
  guestKeysProblem,
} from './guest-image'
import { lmsPublicKeyParams } from './lms'

test('the shipped mirab-guest keys are an LMS SHA-256/192 H20 key and an ML-DSA-87 key', () => {
  expect(guestKeysProblem(GUEST_PUBLIC_KEYS)).toBeUndefined()
  const lms = lmsPublicKeyParams(Buffer.from(GUEST_PUBLIC_KEYS.lms, 'base64'))
  expect(lms?.lmsType).toBe(GUEST_LMS_TYPES.shipped)
  expect(lms).toMatchObject({ n: 24, h: 20, w: 4 })
  expect(Buffer.from(GUEST_PUBLIC_KEYS.mldsa87, 'base64').length).toBe(2592)
})

test('they are the keys keygen made on the signer (their sha256s, as keygen printed them)', () => {
  expect(guestKeyFingerprints(GUEST_PUBLIC_KEYS)).toEqual({
    lms: 'e27e2d322915b1a44a7dad71015196f40ec0f37efd90d79e3b6820f27958f7ab',
    mldsa87: 'b85ed93aadd3b19de6bce59605ae765219c8dff210c6bfc5888a2f035bb665e9',
  })
})

// The mirab-guest public keys this mirab verifies every image manifest with:
// both, always (guest-image.ts verifyGuestSignatures). Post-quantum only
// (addiscorp/aps#29, Sami 3 Dec, following CNSA 2.0):
//   lms      LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4 (NIST SP 800-208),
//            the RFC 8554 §5.3 public key, 48 bytes
//   mldsa87  ML-DSA-87 (FIPS 204), the raw public key, 2592 bytes
// each as base64. Their private halves exist only on our signing machine,
// where `pq-sign keygen` made them (tools/pq-sign, docs/VM.md "Signing
// mirab-guest"); they are never uploaded anywhere. Rotating them is a mirab
// release with the new keys here.
//
// Until Sami runs keygen on the signer, both are empty and every image is
// refused (guest-keys.test.ts fails, so this can't ship that way).
import type { GuestPublicKeys } from './guest-image'

export const GUEST_PUBLIC_KEYS: GuestPublicKeys = {
  lms: '',
  mldsa87: '',
}

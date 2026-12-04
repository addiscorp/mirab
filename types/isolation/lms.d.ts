/** An LMS + LM-OTS parameter set. n = m in every set here. */
export interface LmsParams {
    lmsType: number;
    otsType: number;
    /** Bytes of SHA-256 kept: 32, or 24 for SHA-256/192. */
    n: number;
    h: number;
    w: number;
    p: number;
    ls: number;
}
export declare function lmsParams(lmsType: number, otsType: number): LmsParams | undefined;
export declare const lmsPublicKeyLength: (p: LmsParams) => number;
export declare const lmsSignatureLength: (p: LmsParams) => number;
/** The parameter set an LMS public key (RFC 8554 §5.3) names, when it is
 *  a known one and the key has its length. */
export declare function lmsPublicKeyParams(pub: Uint8Array): LmsParams | undefined;
/**
 * Why `signature` can't be an LMS signature under `publicKey`, before any
 * hash is computed (RFC 8554 Algorithm 6a's checks, and 4b's): undefined
 * when its shape is right. verifyLms refuses on any of these.
 */
export declare function lmsSignatureProblem(publicKey: Uint8Array, signature: Uint8Array): string | undefined;
/**
 * Verify an LMS signature (RFC 8554 §5.4) of `message` under `publicKey`:
 * the leaf index q it used when it verifies, otherwise undefined. Any
 * malformed key or signature is undefined, never a throw.
 */
export declare function verifyLms(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): number | undefined;

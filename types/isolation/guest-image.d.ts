import { z } from 'zod';
import { GUEST_PUBLIC_KEYS } from './guest-keys';
export { GUEST_PUBLIC_KEYS };
/** The two mirab-guest public keys, each base64 of its raw bytes
 *  (guest-keys.ts). */
export interface GuestPublicKeys {
    /** An RFC 8554 LMS public key, LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4. */
    lms: string;
    /** A FIPS 204 ML-DSA-87 public key. */
    mldsa87: string;
}
/** The LMS parameter sets a mirab-guest key may be: SP 800-208's
 *  SHA-256/192 with LMOTS_SHA256_N24_W4. The key mirab ships is
 *  LMS_SHA256_M24_H20 (guest-keys.test.ts); smaller trees are for tests. A
 *  signature must be of its key's set. */
export declare const GUEST_LMS_TYPES: {
    readonly lms: readonly number[];
    readonly ots: 7;
    readonly shipped: 13;
};
/** What each signature file is called next to `manifest.json`. */
export declare const GUEST_SIGNATURES: {
    readonly lms: 'manifest.json.sig.lms';
    readonly mldsa87: 'manifest.json.sig.mldsa87';
};
export type GuestSignatureKind = keyof typeof GUEST_SIGNATURES;
export declare const GUEST_SIGNATURE_KINDS: GuestSignatureKind[];
/** The oldest mirab an image speaking each guest protocol runs under. A
 *  protocol's row never changes once an image with it is published: an image
 *  that needs a newer mirab is a new protocol (GUEST_PROTOCOL, with a new
 *  row), so the per-protocol `latest` an older mirab follows never leads to
 *  an image it can't run. */
export declare const MIN_MIRAB_BY_PROTOCOL: Readonly<Record<number, string>>;
/** The oldest mirab-guest this source accepts from a `latest` pointer: raise
 *  it to retire an image (a hole found in it). A version named on purpose
 *  may still be older. The release stamps a newer floor, the verified
 *  `latest` when it was packaged (lib/release.json `guest_floor`). */
export declare const GUEST_FLOOR = "v2026-12-02-1796194800";
/** How old `latest` may be before `prepare` says it looks frozen. */
export declare const GUEST_STALE_DAYS = 14;
/** This mirab's version for `min_mirab`: a canary counts as its base. */
export declare const MIRAB_BASE_VERSION: string;
/** `v<YYYY-MM-DD in MST>-<unix epoch seconds>`, e.g. `v2026-12-02-1796225574`. */
export declare const GUEST_VERSION_RE: RegExp;
/** The version of an image published at `at`. */
export declare function guestVersion(at?: Date): string;
/** The epoch seconds of a version, or undefined when it isn't one: the date
 *  must be the MST date of the epoch, so a version sorts by time as text. */
export declare function guestVersionEpoch(version: string): number | undefined;
export declare const guestVersionSchema: z.ZodString;
/** a < b: -1, equal: 0, a > b: 1 (plain X.Y.Z). */
export declare function compareSemver(a: string, b: string): number;
/** mirab-guest/latest.json. */
export declare const guestLatestSchema: z.ZodObject<{
    name: z.ZodLiteral<"mirab-guest">;
    version: z.ZodString;
}, z.core.$strip>;
/** What a download's progress and a manifest call a platform's own files;
 *  a layer can't take one of these names. */
export declare const GUEST_ROLES: readonly ['kernel', 'rootfs', 'vz', 'agent'];
export type GuestRole = (typeof GUEST_ROLES)[number];
declare const entry: z.ZodObject<{
    file: z.ZodString;
    sha256: z.ZodString;
    size: z.ZodNumber;
    unpacked: z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>;
    inputs: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type GuestFileEntry = z.infer<typeof entry>;
/** One tool layer: a read-only image mounted at /opt/tools/<name>. */
declare const layer: z.ZodObject<{
    file: z.ZodString;
    sha256: z.ZodString;
    size: z.ZodNumber;
    unpacked: z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>;
    inputs: z.ZodOptional<z.ZodString>;
    name: z.ZodString;
    version: z.ZodString;
    requires: z.ZodArray<z.ZodString>;
}, z.core.$strip>;
export type GuestLayerEntry = z.infer<typeof layer>;
/** What any mirab-guest manifest says about itself, whatever its protocol:
 *  read first, so an image this mirab can't run is refused for that reason. */
export declare const guestManifestHeaderSchema: z.ZodObject<{
    name: z.ZodLiteral<"mirab-guest">;
    version: z.ZodString;
    protocol: z.ZodNumber;
    min_mirab: z.ZodString;
}, z.core.$strip>;
/** mirab-guest/<version>/manifest.json. */
export declare const guestManifestSchema: z.ZodObject<{
    name: z.ZodLiteral<"mirab-guest">;
    version: z.ZodString;
    protocol: z.ZodNumber;
    min_mirab: z.ZodString;
    commit: z.ZodString;
    published_at: z.ZodString;
    components: z.ZodOptional<z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>>;
    platforms: z.ZodObject<{
        'linux-x64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            layers: z.ZodArray<z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
                name: z.ZodString;
                version: z.ZodString;
                requires: z.ZodArray<z.ZodString>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
        'darwin-x64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            layers: z.ZodArray<z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
                name: z.ZodString;
                version: z.ZodString;
                requires: z.ZodArray<z.ZodString>;
            }, z.core.$strip>>;
            vz: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
        }, z.core.$strip>>;
        'darwin-arm64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            layers: z.ZodArray<z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
                name: z.ZodString;
                version: z.ZodString;
                requires: z.ZodArray<z.ZodString>;
            }, z.core.$strip>>;
            vz: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>;
            agent: z.ZodOptional<z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
                inputs: z.ZodOptional<z.ZodString>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
    }, z.core.$strip>;
}, z.core.$strip>;
export type GuestManifest = z.infer<typeof guestManifestSchema>;
export declare const legacyGuestManifestSchema: z.ZodObject<{
    name: z.ZodLiteral<"mirab-guest">;
    version: z.ZodString;
    min_mirab: z.ZodString;
    protocol: z.ZodLiteral<2>;
    commit: z.ZodString;
    published_at: z.ZodString;
    components: z.ZodOptional<z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>>;
    platforms: z.ZodObject<{
        'linux-x64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
        }, z.core.$strip>>;
        'darwin-x64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            vz: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
        }, z.core.$strip>>;
        'darwin-arm64': z.ZodOptional<z.ZodObject<{
            kernel: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            rootfs: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            vz: z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>;
            agent: z.ZodOptional<z.ZodObject<{
                file: z.ZodString;
                sha256: z.ZodString;
                size: z.ZodNumber;
                unpacked: z.ZodObject<{
                    sha256: z.ZodString;
                    size: z.ZodNumber;
                }, z.core.$strip>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
    }, z.core.$strip>;
}, z.core.$strip>;
/** What a published manifest of any protocol must say for a pointer to move
 *  on from it: parsed by its own protocol's schema (a manifest is judged by
 *  the layout it was published with, never by today's), then its version
 *  and commit. A protocol this source has no schema for is an error. */
export declare function publishedManifest(raw: unknown): {
    version: string;
    protocol: number;
    commit: string;
};
/** `names` and every layer they need, in the manifest's order. A name that
 *  is no layer of this image is left out: it isn't a layer's to supply (a
 *  task's `program` may be anything on the base's PATH, `sh` or `git`). */
export declare function layerClosure<L extends {
    name: string;
    requires: string[];
}>(layers: readonly L[], names: readonly string[]): L[];
/** The manifest's bytes, as the release writes them (and signs them). */
export declare const guestManifestJson: (m: GuestManifest) => string;
/** Why this mirab can't run an image that speaks `protocol` and needs
 *  `min_mirab`, or undefined when it can. */
export declare function incompatibility(image: {
    protocol: number;
    min_mirab: string;
}, protocol: number, mirab?: string): string | undefined;
/** The pointer a mirab that speaks `protocol` follows: the newest image for
 *  that protocol. A protocol bump leaves the old pointer on its last image. */
export declare const protocolLatestPath: (protocol: number) => string;
/** The newer of two mirab-guest versions (by epoch). */
export declare const newerGuestVersion: (a: string, b: string) => string;
/** Base64 of raw bytes, nothing else but a trailing newline; undefined
 *  when it isn't. */
export declare function parseBase64Line(text: string): Buffer | undefined;
/** Why `keys` can't be mirab-guest keys, or undefined when they can. */
export declare const guestKeysProblem: (keys: GuestPublicKeys) => "this mirab holds no usable mirab-guest keys (an LMS SHA-256/192 W4 key and an ML-DSA-87 key)" | undefined;
/** sha256 of each key's raw bytes: what lib/release.json stamps as
 *  `guest_keys`, and what pq-sign keygen prints. A key that isn't base64
 *  gets the sha256 of its text, marked, so it matches no real key. */
export declare function guestKeyFingerprints(keys: GuestPublicKeys): {
    lms: string;
    mldsa87: string;
};
/** One id for the pair (an install record's `key`): an image installed under
 *  other keys, or the Ed25519 key before them, is fetched again. */
export declare function guestKeysId(keys: GuestPublicKeys): string;
/**
 * Check `bytes` (a manifest, exactly as fetched) against both signature
 * files' text with both keys: undefined when both verify, otherwise why not.
 * Both are required; a missing or malformed one, or one that doesn't
 * verify, refuses. Never throws.
 */
export declare function verifyGuestSignatures(bytes: Uint8Array, signatures: Partial<Record<GuestSignatureKind, string>>, keys: GuestPublicKeys): string | undefined;
/** The LMS leaf a signature used, once it verifies with `keys` (the
 *  release checks a pointer's q against the signer's state; pq-sign
 *  refuses to sign below it). */
export declare function guestLmsLeaf(bytes: Uint8Array, lmsText: string, keys: GuestPublicKeys): number | undefined;

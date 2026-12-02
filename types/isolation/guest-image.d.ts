import { z } from 'zod';
/** The release workflow's signing key (guest.yml, secret
 *  MIRAB_GUEST_SIGNING_KEY in the `release` environment), public half.
 *  Rotating it is a mirab release with the new key here. */
export declare const GUEST_PUBLIC_KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAWP06yH1Y7hBgdqWarqKpGq2J2RMrYG+d/4GlP4xTcks=\n-----END PUBLIC KEY-----\n";
/** The oldest mirab a guest image built from this tree runs under. Raise it
 *  when an image needs something only a newer mirab knows (a new role, a
 *  manifest field mirab must act on). A protocol change is GUEST_PROTOCOL's
 *  job (session.ts), not this. */
export declare const GUEST_MIN_MIRAB = "0.2.3";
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
declare const entry: z.ZodObject<{
    file: z.ZodString;
    sha256: z.ZodString;
    size: z.ZodNumber;
    unpacked: z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>;
}, z.core.$strip>;
export type GuestFileEntry = z.infer<typeof entry>;
/** mirab-guest/<version>/manifest.json. */
export declare const guestManifestSchema: z.ZodObject<{
    name: z.ZodLiteral<"mirab-guest">;
    version: z.ZodString;
    protocol: z.ZodNumber;
    min_mirab: z.ZodString;
    commit: z.ZodString;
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
export type GuestManifest = z.infer<typeof guestManifestSchema>;
/** The manifest's bytes, as the release writes them (and signs them). */
export declare const guestManifestJson: (m: GuestManifest) => string;
/** Why this mirab can't run an image that speaks `protocol` and needs
 *  `min_mirab`, or undefined when it can. */
export declare function incompatibility(image: {
    protocol: number;
    min_mirab: string;
}, protocol: number, mirab?: string): string | undefined;
/** sha256 of the key's DER (SubjectPublicKeyInfo): what lib/release.json
 *  stamps as `guest_key`. */
export declare const keyFingerprint: (pem: string) => string;
/** The signature file's text: base64 of 64 raw bytes, nothing else but
 *  surrounding whitespace. */
export declare function parseSignature(text: string): Uint8Array<ArrayBuffer> | undefined;
/** `bytes` were signed by the private half of `publicKeyPem` (Ed25519, as
 *  `openssl pkeyutl -sign -rawin` and node's `sign(null, …)` sign). Any
 *  malformed key or signature is false, never a throw. */
export declare function verifyGuestSignature(bytes: Uint8Array, signatureText: string, publicKeyPem: string): Promise<boolean>;
export {};

import { type GuestFileEntry, type GuestManifest } from './guest-image';
/** Where mirab's releases live. */
export declare const RELEASES = "https://mirab-releases.addis.gg";
/** Where mirab-guest lives: the same bucket, its own prefix (APS 12). */
export declare const GUEST_RELEASES = "https://mirab-releases.addis.gg/mirab-guest";
export declare const MIRAB_VERSION: string;
/** What a mirab's `lib/` says about how it was released. */
export interface ReleaseStamp {
    /** lib/release.json exists: this is a packaged mirab (scripts/package.sh). */
    packaged: boolean;
    /** The release it was packaged as; undefined unpackaged or damaged. */
    release?: string;
    /** `guest_key`: the fingerprint of the mirab-guest key it was packaged
     *  with (GUEST_PUBLIC_KEY's, or the stamp is damaged). */
    guestKey?: string;
    /** `guest_floor`: the mirab-guest `latest` when it was packaged. */
    guestFloor?: string;
    /** Why the stamp can't be trusted: it exists but can't be read or parsed,
     *  or names a guest key this source doesn't hold. Every image is refused. */
    damaged?: string;
    /** `<lib>/../libexec/mirab-vz` when packaged and executable. */
    bundledVz?: string;
}
/** Read `<lib>/release.json`, the stamp scripts/package.sh writes. Only a
 *  missing file means "not packaged" (a checkout, the npm library). A stamp
 *  that exists but is empty, cut short, unreadable or malformed, or that
 *  names another guest key than this source's, fails closed: every VM image
 *  is refused, and it says why. */
export declare function readStamp(lib: string | undefined, publicKey?: string): ReleaseStamp;
/** The release this copy of mirab was installed from (`0.1.0-canary-abc1234`):
 *  the release workflow stamps release.json into what it ships. From a
 *  checkout there is none, and the package version stands in. */
export declare const MIRAB_RELEASE: string;
/** The guest key this copy's stamp names (lib/release.json `guest_key`):
 *  GUEST_PUBLIC_KEY's fingerprint in a packaged mirab, undefined elsewhere. */
export declare const GUEST_KEY_STAMPED: string | undefined;
/** The oldest mirab-guest this copy takes from a `latest` pointer: the
 *  newer of GUEST_FLOOR and its stamp's `guest_floor`. */
export declare const GUEST_FLOOR_IN_FORCE: string;
/** Why this copy's lib/release.json can't be trusted, if it can't. */
export declare const VM_STAMP_DAMAGED: string | undefined;
/** The mirab-vz shipped in a packaged mirab for macOS (scripts/package.sh:
 *  `libexec/mirab-vz`, next to Bun), which the app embedding mirab signs
 *  with its own identity. Undefined outside a packaged mirab, or where there
 *  is none (Linux). */
export declare const bundledVz: () => string | undefined;
/** The vz helper `vm` runs when isolation.json names none: the one shipped
 *  with mirab, else the published one in <config dir>/vm when it was
 *  fetched, else `mirab-vz` on PATH (scripts/build-vz-helper.sh). */
export declare function defaultVz(configDir: string, bundled?: string | undefined): string;
/** Where the guest kernel, rootfs, (macOS) vz helper and macOS guest agent live, published or
 *  built by `bun run vm:image`; `vm` uses them when isolation.json names no
 *  other files. */
export declare function vmImagePaths(configDir: string): {
    dir: string;
    kernel: string;
    rootfs: string;
    vz: string;
    /** The guest agent macOS guests run (mirab image pull macos installs it). */
    agent: string;
    record: string;
};
/** The VM platforms mirab-guest publishes, and the file each role is built as. */
export declare const VM_PLATFORMS: {
    readonly 'linux-x64': {
        readonly kernel: 'vmlinux';
        readonly rootfs: 'rootfs.ext4';
    };
    readonly 'darwin-x64': {
        readonly kernel: 'bzImage';
        readonly rootfs: 'rootfs.ext4';
        readonly vz: 'mirab-vz';
    };
    readonly 'darwin-arm64': {
        readonly kernel: 'Image';
        readonly rootfs: 'rootfs.ext4';
        readonly vz: 'mirab-vz';
        readonly agent: 'mirab-guest-agent';
    };
};
export type VmPlatform = keyof typeof VM_PLATFORMS;
export type VmRole = 'kernel' | 'rootfs' | 'vz' | 'agent';
export declare const vmPlatform: (platform?: string, arch?: string) => VmPlatform | undefined;
export type VmFileEntry = GuestFileEntry;
export type VmManifest = GuestManifest;
export declare class VmImageError extends Error {
}
/** The image this mirab was asked for, or the newest one for its guest
 *  protocol, needs a newer mirab: updating mirab is the fix, not a retry. */
export declare class VmImageIncompatible extends VmImageError {
    /** The mirab-guest version that needs a newer mirab. */
    readonly version: string;
    constructor(message: string, 
    /** The mirab-guest version that needs a newer mirab. */
    version: string);
}
/** What the next tier hint says when no image could be fetched. */
export declare const VM_IMAGE_FALLBACK_HINT = "connect and retry, build the image yourself (docs/VM.md), or use --isolation container|host";
/** What an image is checked with; tests name their own. */
export interface ReleaseTrust {
    /** The mirab-guest public key (PEM). Default: GUEST_PUBLIC_KEY. */
    publicKey?: string;
    /** Default: the mirab-vz shipped with mirab (bundledVz); null: none. */
    bundledVz?: string | null;
    /** Default: why this copy's stamp is damaged (VM_STAMP_DAMAGED); null:
     *  not damaged. A damaged stamp refuses every image. */
    stampDamaged?: string | null;
    /** The oldest version taken from a pointer. Default: GUEST_FLOOR_IN_FORCE. */
    floor?: string;
}
/** The mirab-guest version installed in <config dir>/vm, if any. */
export declare function installedGuestVersion(configDir: string): string | undefined;
/** A published image this mirab can run is installed and intact (cheap:
 *  sizes); `version` asks for that mirab-guest version only. */
export declare function releaseImageInstalled(configDir: string, platform?: "darwin-arm64" | "darwin-x64" | "linux-x64" | undefined, o?: {
    version?: string;
} & ReleaseTrust): boolean;
/** What `prepare` would fetch, without fetching the files: the control
 *  protocol's `image_info`. */
export interface GuestImageInfo {
    /** The version `prepare` would install (the named one, or `latest`'s). */
    version: string;
    /** This mirab can run it. */
    compatible: boolean;
    /** Why not, or why `prepare` would keep the installed image instead. */
    detail?: string;
    /** Compressed bytes to download, and bytes on disk once unpacked, for
     *  this machine's platform (without a mirab-vz this copy ships itself). */
    downloadBytes: number;
    diskBytes: number;
    /** The version installed now, if any; `current`: it is this one. */
    installed?: string;
    current: boolean;
}
/** Resolve the version `prepare` would install and read its signed manifest
 *  (no image file is fetched). Throws VmImageError as `prepare` would. */
export declare function guestImageInfo(o: {
    configDir: string;
    version?: string;
    platform?: VmPlatform;
    base?: string;
} & ReleaseTrust): Promise<GuestImageInfo>;
/** `bun run vm:image` (or another hand build) owns <config dir>/vm: never overwrite it. */
export declare const localImageInstalled: (configDir: string) => boolean;
export interface EnsureOptions extends ReleaseTrust {
    configDir: string;
    /** A mirab-guest version to use (`v2026-12-02-1796225574`), installed even
     *  when older than the one in place (a rollback). Default: `latest`. */
    version?: string;
    /** Look for a newer `latest` even with a usable image installed (`prepare`
     *  does; a VM start doesn't, and runs offline). */
    update?: boolean;
    /** Default: this machine's; null: a machine with no published image. */
    platform?: VmPlatform | null;
    /** The mirab-guest root (GUEST_RELEASES); tests point it at a fake. */
    base?: string;
    log?: (line: string) => void;
    /** Bytes as they arrive, for a progress bar: at most once per whole
     *  percent of each file, and once when it is complete. A caller that joins
     *  a download already under way sees it from that point on. */
    progress?: (p: VmImageProgress) => void;
    /** This caller no longer wants the image (its client left). The download
     *  stops, and its stage is removed, once no caller wants it. */
    signal?: AbortSignal;
    /** No byte for this long fails the download (default 60 s). */
    idleMs?: number;
}
/** How far a download is, in compressed bytes (what crosses the network). */
export interface VmImageProgress {
    role: VmRole;
    done: number;
    total: number;
    /** Over every file of the image. */
    imageDone: number;
    imageTotal: number;
}
type EnsureResult = 'installed' | 'downloaded' | 'local';
/**
 * Make sure <config dir>/vm holds a mirab-guest image this mirab can run:
 * nothing to do when one is installed (offline is fine) unless `update` or a
 * `version` other than the installed one asks for more; otherwise resolve
 * the version, verify its signed manifest, download, verify and install it.
 * Throws VmImageError with the reason and the fallback when it cannot.
 *
 * Callers at the same time share one download: in this process through
 * `flights`, across processes through a lock file in <config dir>/vm, whose
 * holder downloads while the others wait and then find the image installed.
 */
export declare function ensureVmImage(o: EnsureOptions): Promise<EnsureResult>;
export {};

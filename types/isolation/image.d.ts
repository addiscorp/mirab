import { z } from 'zod';
/** Where mirab's releases and guest images live. */
export declare const RELEASES = "https://mirab-releases.addis.gg";
export declare const MIRAB_VERSION: string;
/** The sha256 of each `<release>/vm/manifest.json` this copy of mirab
 *  accepts, by release: the canary's and the stable one its promotion writes
 *  (scripts/vm-release.ts `pins`). */
export type VmManifestPins = Readonly<Record<string, string>>;
/** What a mirab's `lib/` says about how it was released. */
export interface ReleaseStamp {
    /** lib/release.json exists: this is a packaged mirab (scripts/package.sh). */
    packaged: boolean;
    /** The release it was packaged as; undefined unpackaged or damaged. */
    release?: string;
    /** `vm_manifest`: undefined for no pins (unpackaged, or a stamp written
     *  without a vm dir); `{}`, refusing every manifest, when the stamp is damaged. */
    pins?: VmManifestPins;
    /** Why the stamp can't be trusted: it exists but can't be read or parsed. */
    damaged?: string;
    /** `<lib>/../libexec/mirab-vz` when packaged and executable. */
    bundledVz?: string;
}
/** Read `<lib>/release.json`, the stamp scripts/package.sh writes. Only a
 *  missing file means "not packaged" (a checkout, the npm library). A stamp
 *  that exists but is empty, cut short, unreadable or malformed fails
 *  closed: it pins nothing, so every VM manifest is refused, and says why. */
export declare function readStamp(lib: string | undefined): ReleaseStamp;
/** The release this copy of mirab was installed from (`0.1.0-canary-abc1234`):
 *  the release workflow stamps release.json into what it ships. From a
 *  checkout there is none, and the package version stands in. */
export declare const MIRAB_RELEASE: string;
/** What the release stamped into lib/release.json (`vm_manifest`), so the
 *  archive Ava pins by sha256 also vouches for the VM manifest it fetches.
 *  Undefined for a build with no stamp (a checkout, the npm library, a local
 *  scripts/package.sh run): those trust the manifest as fetched. A damaged
 *  stamp pins nothing, so every manifest is refused (VM_STAMP_DAMAGED). */
export declare const VM_MANIFEST_PINS: VmManifestPins | undefined;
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
/** The VM platforms a release publishes, and the file each role is built as. */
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
declare const entry: z.ZodObject<{
    file: z.ZodString;
    sha256: z.ZodString;
    size: z.ZodNumber;
    unpacked: z.ZodObject<{
        sha256: z.ZodString;
        size: z.ZodNumber;
    }, z.core.$strip>;
}, z.core.$strip>;
export type VmFileEntry = z.infer<typeof entry>;
export declare const vmManifestSchema: z.ZodObject<{
    version: z.ZodString;
    protocol: z.ZodNumber;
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
export type VmManifest = z.infer<typeof vmManifestSchema>;
export declare class VmImageError extends Error {
}
/** What the next tier hint says when no image could be fetched. */
export declare const VM_IMAGE_FALLBACK_HINT = "connect and retry, build the image yourself (docs/VM.md), or use --isolation container|host";
/** Where the pins and the bundled helper come from; tests name their own. */
export interface ReleaseTrust {
    /** Default: this copy's stamp (VM_MANIFEST_PINS); null: unpinned. */
    pins?: VmManifestPins | null;
    /** Default: the mirab-vz shipped with mirab (bundledVz); null: none. */
    bundledVz?: string | null;
}
/** The published image for this CLI version and platform is installed and intact (cheap: sizes).
 *  A pinned mirab also wants it installed from the manifest it pins. */
export declare function releaseImageInstalled(configDir: string, version?: string, platform?: "darwin-arm64" | "darwin-x64" | "linux-x64" | undefined, trust?: ReleaseTrust): boolean;
/** `bun run vm:image` (or another hand build) owns <config dir>/vm: never overwrite it. */
export declare const localImageInstalled: (configDir: string) => boolean;
export interface EnsureOptions extends ReleaseTrust {
    configDir: string;
    version?: string;
    /** Default: this machine's; null: a machine with no published image. */
    platform?: VmPlatform | null;
    /** The release root (cli/ on the bucket); tests point it at a fake. */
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
 * Make sure <config dir>/vm holds the published guest image for this mirab
 * version and platform: nothing to do when it is already there (offline is
 * fine), otherwise download, verify and install it. Throws VmImageError with
 * the reason and the fallback when it cannot.
 *
 * Callers at the same time share one download: in this process through
 * `flights`, across processes through a lock file in <config dir>/vm, whose
 * holder downloads while the others wait and then find the image installed.
 */
export declare function ensureVmImage(o: EnsureOptions): Promise<EnsureResult>;
export {};

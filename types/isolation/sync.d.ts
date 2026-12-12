import type { Entry, GuestFiles } from './session';
export type Manifest = Map<string, Entry>;
export type RecoveryLocation = {
    directory: string;
    note: string;
};
export interface SyncResult {
    written: string[];
    deleted: string[];
    conflicts: {
        path: string;
        reason: string;
        saved?: string;
    }[];
    /** What the agent changed about itself (its definition, `.env`): saved
     *  aside, never applied, for the person to review. */
    held: {
        path: string;
        reason: string;
        saved?: string;
    }[];
    rejected: {
        path: string;
        reason: string;
    }[];
    /** Final VM sync only: private retained workspace and recovery note. */
    recovery?: RecoveryLocation;
}
/** The host side of the guest agent's `list` op: same walk, same fields. */
export declare function hostManifest(root: string): Promise<Manifest>;
/** Equal for sync purposes: kind, content or link target, and permission bits. */
export declare function sameEntry(a?: Entry, b?: Entry): boolean;
export declare function validPath(p: unknown): p is string;
/** What an agent is, and what it may reach: its definition (`agent/`: the
 *  manifest's domains, packages and tools, its instructions) and the
 *  project's `.env` (which secrets it names). A VM's change to these never
 *  lands on its own: it would be the agent widening itself for its next
 *  session. Held aside for the person instead. */
export declare function selfDefinition(path: string): boolean;
/** Guest Git state is never adopted as trusted host repository metadata. */
export declare function protectedMetadata(path: string): boolean;
export interface SyncOptions {
    /** Host directory the guest's copy came from. */
    root: string;
    /** Where the guest sees it. */
    guestRoot: string;
    files: GuestFiles;
    /** Updated only for applied/resolved changes; conflicts stay pending. */
    baseline: Manifest;
    /** Conflicting bytes and adjacent metadata are saved outside the root. */
    conflictDir: string;
    /** Refuse a sync that would copy more than this many bytes. */
    maxBytes?: number;
}
export declare function syncBack(o: SyncOptions): Promise<SyncResult>;
export declare function describeSync(r: SyncResult): string;

import { requireVm, type Isolation } from './isolation';
import type { StationConfig } from './station/config';
import type { Upstream } from 'rixse';
import { type SyncResult, type RecoveryLocation } from './isolation/sync';
export declare const GUEST_AGENT = "/usr/local/bin/mirab-guest-agent";
export interface VmChild {
    pid: number;
    write(data: string | Uint8Array): void;
    resize(cols: number, rows: number): void;
    onData(cb: (data: Buffer) => void): void;
    onExit(cb: (e: {
        exitCode: number;
        signal?: number;
    }) => void): void;
    pause(): void;
    resume(): void;
    /** Hang up the guest session (the agent gets SIGHUP). */
    kill(): void;
    /** Copy the guest's changes to the working directory back to the host now. */
    sync(): Promise<SyncResult>;
    /** Sync once, then stop; incomplete sync retains the workspace for recovery. */
    dispose(): Promise<SyncResult | undefined>;
    /** Available even when final sync throws; contains only private local paths. */
    readonly recovery?: RecoveryLocation;
}
export declare class VmSyncError extends Error {
    readonly recovery: RecoveryLocation;
    constructor(message: string, recovery: RecoveryLocation, cause: unknown);
}
/** Shut down the VM without deleting work that could not safely reach the host. */
export declare function finishVmSync(sync: () => Promise<SyncResult>, isolation: Pick<Isolation, 'close'>, vmDir: string, log?: (line: string) => void): Promise<SyncResult>;
/**
 * Git in the guest trusts the work directory. Its files keep the host user's
 * uid (mke2fs -d copies ownership) while the agent runs as root, so without
 * this every git command in /workspace stops at "detected dubious ownership".
 * Set through git's environment config, so it needs no change to the image.
 */
export declare const guestGitEnvironment: (work?: string) => {
    GIT_CONFIG_COUNT: string;
    GIT_CONFIG_KEY_0: string;
    GIT_CONFIG_VALUE_0: string;
};
/** Env for the guest: a fixed baseline plus only what the adapter or profile added; never the host env. */
export declare function guestEnvironment(hostEnv: Record<string, string | undefined>, baseline: Record<string, string | undefined>, allowlist?: string[]): Record<string, string>;
/** Moved to isolation (the runner side needs it without the agent session code). */
export { requireVm };
export declare function startVmChild(opts: {
    configDir: string;
    sessionId: string;
    cwd: string;
    binary: string;
    args: string[];
    env: Record<string, string>;
    cols: number;
    rows: number;
    log?: (line: string) => void;
    /** The station, for Claude Code on the person's own subscription. */
    station?: {
        config: StationConfig;
        /** Where its decisions go (JSON lines). */
        auditLog: string;
        /** Where the claude route goes; tests point it at a stand-in. */
        upstream?: string;
        /** Where the hosts the station opens are; tests point them at a stand-in. */
        opened?: (host: string) => Promise<Upstream>;
    };
}): Promise<VmChild>;

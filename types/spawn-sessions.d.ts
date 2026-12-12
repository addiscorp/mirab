import type { SessionState } from './spawn-events';
import type { NudgeStatus } from './spawn-nudge';
import { lstat } from 'node:fs/promises';
export type ChannelStatus = {
    repo: string;
    state: 'connecting' | 'listening' | 'error';
    error?: string;
};
export type LocalSession = SessionState & {
    id: string;
    agent: string;
    profile?: string;
    identity?: string;
    channels?: ChannelStatus[];
    held?: {
        queued: number;
        reason: string;
    };
    nudges?: NudgeStatus[];
    /** Detached sessions (`mirab spawn --detach`) only. */
    detached?: true;
    viewers?: number;
    interactive?: boolean;
    cols?: number;
    rows?: number;
    log?: string;
    cwd: string;
    pid: number;
    childPid: number;
    started: string;
};
export declare const MAX_MESSAGE_BYTES: number;
export declare const sessionsDirectory: () => string;
export declare function socketPath(id: string, directory?: string): string;
export declare function requireUnix(): void;
export declare function privateSessionsDirectory(): Promise<string>;
export interface SyncSummary {
    written: number;
    deleted: number;
    rejected: number;
    conflicts: {
        path: string;
        reason: string;
        saved?: string;
    }[];
    /** What the agent changed about itself: held aside, never applied. */
    held: {
        path: string;
        reason: string;
        saved?: string;
    }[];
}
export declare function localRequest(path: string, request: {
    type: 'sync';
}, timeoutMs?: number): Promise<SyncSummary>;
export declare function localRequest(path: string, request: {
    type: 'info';
} | {
    type: 'send';
    message: string;
}, timeoutMs?: number): Promise<LocalSession | {
    queued: true;
}>;
export declare function liveSessions(): Promise<LocalSession[]>;
/** Probe first; unlink only a refused socket whose inode still belongs to that probe. */
export declare function removeDeadSocket(path: string, error?: unknown, socket?: Awaited<ReturnType<typeof lstat>>): Promise<boolean>;

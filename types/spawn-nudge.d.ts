import { z } from 'zod';
import type { AgentState } from './spawn-events';
/** Watchdog nudges: mirab pokes a stalled spawned agent through the ordinary
 * injection queue. Rules come from the agent profile and `mirab spawn --nudge`. */
export type NudgeRule = {
    spec: string;
    kind: 'idle';
    after: string;
    ms: number;
    limit?: number;
    message?: string;
} | {
    spec: string;
    kind: 'waiting';
    after: string;
    ms: number;
} | {
    spec: string;
    kind: 'ci';
    repo: string;
} | {
    spec: string;
    kind: 'mention-unanswered';
    after: string;
    ms: number;
};
/** `idle:<duration>[:<limit>][:<message>]`, `waiting:<duration>`,
 * `ci:<owner/repo>`, `mention-unanswered:<duration>`. */
export declare const nudgeRule: z.ZodPipe<z.ZodString, z.ZodTransform<{
    spec: string;
    kind: 'idle';
    after: string;
    ms: number;
    limit?: number;
    message?: string;
} | {
    spec: string;
    kind: 'waiting';
    after: string;
    ms: number;
} | {
    spec: string;
    kind: 'ci';
    repo: string;
} | {
    spec: string;
    kind: 'mention-unanswered';
    after: string;
    ms: number;
}, string>>;
/** The stored form: the spec text, checked by the same grammar. */
export declare const nudgeSpec: z.ZodString;
export declare function parseNudge(spec: string): NudgeRule;
export declare const IDLE_PROMPT = "Report status: what's done, what's blocked, and next step. If background work finished, read its results now.";
/** Local events-stream record; it never changes the agent's busy/idle state. */
export type NudgeEvent = {
    type: 'nudge';
    rule: string;
    session: string;
    /** Queued as a prompt; false for `waiting`, where a human must answer. */
    queued: boolean;
    fired: number;
    ts: string;
    repo?: string;
    message?: string;
    run?: number;
    error?: string;
};
export type NudgeStatus = {
    rule: string;
    fired: number;
    /** ISO time the rule is next due, or null while it is not armed. */
    nextDue: string | null;
    limit?: number;
    lastFired?: string;
};
export type Clock = {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
};
/** Mention records from the bridge: only delivered ones start a clock. */
type Delivered = {
    type: string;
    stage?: string;
    repo?: string;
    message?: string;
    id?: string;
    author?: string;
};
export declare class Watchdog {
    private readonly o;
    private readonly slots;
    private readonly clock;
    private readonly started;
    private current;
    /** A nudge was queued, so the next turn is the agent answering it. */
    private nudgeTurn;
    private readonly branches;
    private readonly seenRuns;
    private closed;
    constructor(o: {
        rules: NudgeRule[];
        session: string;
        /** The server identity (`sponsor/label`) whose PRs and replies count. */
        agent?: string;
        enqueue: (text: string) => void;
        emit: (event: NudgeEvent) => void;
        /** Posts a channel note; `repo` is the rule's own repo when it has one. */
        note?: (text: string, repo?: string) => Promise<unknown>;
        /** Whether the agent posted in `repo` after channel message `cursor`. */
        replied?: (repo: string, cursor: string) => Promise<boolean>;
        clock?: Clock;
    });
    /** Repos the `ci` rules read from the existing events subscription. */
    get repos(): string[];
    /** Every published agent event; only transitions matter. */
    state(next: AgentState): void;
    /** Bridge records; a delivered mention starts the `mention-unanswered` clocks. */
    bridge(event: Delivered): void;
    /** Pages from the events subscription the bridge already holds. */
    events(repo: string, events: {
        event: string;
        payload: unknown;
    }[]): void;
    status(): NudgeStatus[];
    close(): void;
    private arm;
    private cancel;
    private idle;
    private waiting;
    private unanswered;
    private fire;
}
export {};

import type { AgentEvent } from '../spawn-events';
export type AdapterContext = {
    id: string;
    directory: string;
    command: string[];
    environment?: NodeJS.ProcessEnv;
    emit?: (event: AgentEvent) => void;
    onCleanup?: (cleanup: () => void) => void;
};
export type RuntimeSettings = {
    model?: string;
    effort?: string;
};
export type RuntimeFlags = (settings: RuntimeSettings) => string[];
export type AgentAdapter = {
    profileArgs: RuntimeFlags;
    name: string;
    prepare(context: AdapterContext, args: string[]): Promise<{
        args: string[];
        cleanup(): void;
        receive?: (raw: unknown) => void;
    }>;
    translate(session: string, raw: unknown): AgentEvent | null;
    /** For a runtime that reports only turn ends: terminal-quiet readiness
     * (see QuietIdle). `dialogs` matches screen text with whitespace removed. */
    quiet?: {
        startupMs: number;
        busyMs: number;
        dialogs?: RegExp;
    };
};
export declare function event(session: string, agent: string, type: AgentEvent['type'], raw: unknown, tool?: string): AgentEvent;
export declare function payload(raw: unknown): Record<string, unknown> | null;
export declare const shellQuote: (value: string) => string;
export declare function nativeOptions(args: string[]): string[];

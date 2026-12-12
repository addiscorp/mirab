import { type Manifest } from './manifest';
export type Gateway = Manifest['gateway'];
export interface Reach {
    domains: string[];
    packages: string[];
    /** As approved; `{}` is no rules (rixse's defaults). */
    gateway: Gateway;
}
/** Why rixse would refuse `g` when a session starts, or null: checked before
 *  a section is recorded or waits, so one can never be approved and then stop
 *  every session. */
export declare function gatewayProblem(g: Gateway): string | null;
/** What the person approved for `project`'s agent, if anything yet. */
export declare const approvedReach: (configDir: string, project: string) => Reach | undefined;
/** What the agent last asked for beyond its approval, waiting. */
export declare const pendingReach: (configDir: string, project: string) => Reach | undefined;
export interface Beyond {
    domains: string[];
    packages: string[];
    /** The gateway section asked for, when it isn't the approved one. */
    gateway?: Gateway;
}
/** What `asked` adds to `approved`. */
export declare const beyond: (approved: Reach, asked: Reach) => Beyond;
/**
 * The manifest as it may run: its domains and packages narrowed to what the
 * person approved. Only a session the person starts (`record`, mirab dev)
 * records a first approval, and says what it was; anything else (looking at
 * the manifest, building its image) approves nothing. After that, anything
 * new is left out, kept as pending, and said; what the agent no longer asks
 * for is no longer approved, so dropping something and adding it back asks
 * again.
 */
export declare function withinApproval(configDir: string, project: string, manifest: Manifest, o: {
    record: boolean;
    log?: (line: string) => void;
}): Manifest;
/** The person's yes to what waits, exactly as they were shown it: `shown`
 *  must equal what is pending now, or nothing is approved. */
export declare function approvePending(configDir: string, project: string, shown: Reach): Reach | undefined;
export declare function describe(r: Beyond): string;
/** A gateway section in full, as a person approves it: every rule and key. */
export declare function describeGateway(g: Gateway): string;

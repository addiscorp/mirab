import { type GatewayConfig, type GatewaySession, type Route, type Upstream } from 'rixse';
import type { Isolation } from '../isolation/session';
import type { StationConfig } from './config';
/** Where the gateway's authority lands in the guest. */
export declare const GUEST_CA = "/usr/local/share/ca-certificates/mirab-station.crt";
/** The gateway's address in the guest. */
export declare const GUEST_PROXY = "http://127.0.0.1:8790";
export interface VmStation {
    /** What the guest's programs get: a placeholder per secret, and the gateway as their proxy. */
    env: Record<string, string>;
    /** Things the person should know. */
    notes: string[];
    /** Serves the VM's way out, and makes the guest trust the gateway's authority. */
    attach(iso: Isolation): Promise<void>;
    /** Held, asked, decided, sent, denied, as they happen. */
    events: GatewaySession['events'];
    /** A person's answer to one of this session's held requests. */
    decide: GatewaySession['decide'];
    close(): Promise<void>;
}
export declare function vmStation(o: {
    project: string;
    station: StationConfig;
    configDir: string;
    zone: string;
    auditLog: string;
    routes: Record<string, Route>;
    allow: string[];
    /** Whose grants: `project:<real path>`. */
    agent: string;
    /** Tests point the hosts the gateway opens at a local stand-in. */
    upstream?: (host: string) => Promise<Upstream>;
    /** The agent's gateway section, as the person approved it. */
    config?: GatewayConfig;
}): Promise<VmStation>;

import type { Vault } from 'rixse';
/** The hosts harar lets `key` go to (`*.` for any name under one). */
export declare function hararHosts(socket: string, key: string): Promise<string[]>;
/** `key`'s value for one request to `host`: harar decides, and records the host. */
export declare function hararSend(socket: string, key: string, host: string): Promise<string>;
/** harar at `socket`, as the gateway's vault. */
export declare function hararVault(socket: string): Vault;

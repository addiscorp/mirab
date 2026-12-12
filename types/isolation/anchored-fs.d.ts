import type { Entry } from './session';
export declare class AnchoredDirectory {
    readonly fd: number;
    constructor(fd: number);
    static open(path: string): AnchoredDirectory;
    close(): void;
    directory(name: string, create?: boolean): AnchoredDirectory;
    parent(rel: string, create?: boolean): AnchoredDirectory;
    entry(name: string, rel: string, skipUnsupported?: boolean): Entry | undefined;
    remove(name: string, directory: boolean): void;
    mode(name: string, mode: number, directory: boolean): void;
    /** A regular file's bytes and its entry, hashed from those same bytes;
     *  undefined when `name` is gone or is anything but a file. */
    read(name: string, rel: string): {
        entry: Entry;
        data: Buffer;
    } | undefined;
    put(name: string, e: Entry, data?: Buffer, replaceDirectory?: boolean): void;
}

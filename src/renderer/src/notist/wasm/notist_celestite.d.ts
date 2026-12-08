/* tslint:disable */
/* eslint-disable */

export class NotistCelestiteSession {
    free(): void;
    [Symbol.dispose](): void;
    analyzeDoc(path: string): any;
    completions(path: string, utf16_offset: number): any;
    evalPreviewWidgets(path: string): any;
    hover(path: string, utf16_offset: number): any;
    listMissingImports(path: string): any;
    constructor();
    parseEditorDecor(path: string): any;
    removeFile(path: string): boolean;
    setFile(path: string, content: string): boolean;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_notistcelestitesession_free: (a: number, b: number) => void;
    readonly notistcelestitesession_analyzeDoc: (a: number, b: number, c: number) => [number, number, number];
    readonly notistcelestitesession_completions: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly notistcelestitesession_evalPreviewWidgets: (a: number, b: number, c: number) => [number, number, number];
    readonly notistcelestitesession_hover: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly notistcelestitesession_listMissingImports: (a: number, b: number, c: number) => [number, number, number];
    readonly notistcelestitesession_new: () => number;
    readonly notistcelestitesession_parseEditorDecor: (a: number, b: number, c: number) => [number, number, number];
    readonly notistcelestitesession_removeFile: (a: number, b: number, c: number) => number;
    readonly notistcelestitesession_setFile: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

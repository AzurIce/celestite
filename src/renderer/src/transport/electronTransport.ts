import {
  DESKTOP_LOCAL_CAPABILITIES,
  type TransportCapabilities,
} from "../../../shared/capabilities";
import type {
  CelestiteApi,
  ListAllFilesOptions,
  VaultSearchOptions,
  VaultSearchResult,
} from "../../../shared/ipc";
import { createElectronAssetUrlResolver } from "./assets";
import type { CelestiteTransport } from "./types";

export function createElectronTransport(api: CelestiteApi): CelestiteTransport {
  const assets = createElectronAssetUrlResolver();
  const capabilities: TransportCapabilities = { ...DESKTOP_LOCAL_CAPABILITIES };

  const getCapabilities = async (): Promise<TransportCapabilities> => {
    if (api.getCapabilities) {
      const caps = await api.getCapabilities();
      Object.assign(capabilities, caps);
      return { ...capabilities };
    }
    return { ...capabilities };
  };

  const listAllFiles = async (
    scopeOrOptions?: string | ListAllFilesOptions,
    signal?: AbortSignal,
  ): Promise<string[]> => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    if (api.listAllFiles) {
      return api.listAllFiles(scopeOrOptions);
    }
    return [];
  };

  const searchVault = async (
    query: string,
    options?: VaultSearchOptions,
    signal?: AbortSignal,
  ): Promise<VaultSearchResult> => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    if (!api.searchVault) {
      return {
        query,
        matches: [],
        fileCount: 0,
        truncated: false,
        engine: "node",
      };
    }

    const queryId = options?.queryId;
    const onAbort = () => {
      if (queryId && api.cancelSearch) {
        void api.cancelSearch(queryId).catch(() => undefined);
      }
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const result = await api.searchVault(query, options);
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      return result;
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const overrides: Record<PropertyKey, unknown> = {
    capabilities,
    assets,
    getCapabilities,
    listAllFiles,
    searchVault,
  };

  // Electron's `contextBridge.exposeInMainWorld` deeply freezes `window.celestite`
  // (every property is non-writable and non-configurable). Using `api` directly as
  // the Proxy target violates ECMAScript's Proxy [[Get]] invariant whenever the
  // trap returns a bound or overridden function, throwing a TypeError at runtime.
  // Wrap a fresh extensible target object instead and delegate reads to `api`.
  const boundFnCache = new WeakMap<(...args: unknown[]) => unknown, unknown>();

  const readProp = (prop: PropertyKey): unknown => {
    if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
      return overrides[prop];
    }
    const value: unknown = Reflect.get(api, prop, api);
    if (typeof value === "function") {
      const fn = value as (...args: unknown[]) => unknown;
      let bound = boundFnCache.get(fn);
      if (bound === undefined) {
        bound = fn.bind(api);
        boundFnCache.set(fn, bound);
      }
      return bound;
    }
    return value;
  };

  return new Proxy({} as CelestiteTransport, {
    get(_target, prop) {
      return readProp(prop);
    },
    has(_target, prop) {
      return (
        Object.prototype.hasOwnProperty.call(overrides, prop) ||
        Reflect.has(api, prop)
      );
    },
    ownKeys() {
      return Array.from(
        new Set<string | symbol>([
          ...Reflect.ownKeys(api),
          ...Reflect.ownKeys(overrides),
        ]),
      );
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (
        Object.prototype.hasOwnProperty.call(overrides, prop) ||
        Reflect.has(api, prop)
      ) {
        return {
          configurable: true,
          enumerable: true,
          writable: false,
          value: readProp(prop),
        };
      }
      return undefined;
    },
  });
}

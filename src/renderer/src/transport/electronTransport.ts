import {
  DESKTOP_LOCAL_CAPABILITIES,
  type TransportCapabilities,
} from "../../../shared/capabilities";
import type {
  CelestiteApi,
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

  const listAllFiles = async (scope?: string): Promise<string[]> => {
    if (api.listAllFiles) {
      return api.listAllFiles(scope);
    }
    return [];
  };

  const searchVault = async (
    query: string,
    options?: VaultSearchOptions,
  ): Promise<VaultSearchResult> => {
    if (api.searchVault) {
      return api.searchVault(query, options);
    }
    return { query, matches: [], truncated: false, engine: "node" };
  };

  return new Proxy(api as CelestiteTransport, {
    get(target, prop, receiver) {
      if (prop === "capabilities") return capabilities;
      if (prop === "assets") return assets;
      if (prop === "getCapabilities") return getCapabilities;
      if (prop === "listAllFiles") return listAllFiles;
      if (prop === "searchVault") return searchVault;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

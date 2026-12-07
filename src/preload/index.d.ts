import type { CelestiteApi } from "@shared/ipc";

declare global {
  interface Window {
    celestite: CelestiteApi;
  }
}

export {};

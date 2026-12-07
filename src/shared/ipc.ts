export const IPC_CHANNELS = {
  PING: "app:ping",
  GET_VERSIONS: "app:get-versions",
} as const;

export interface AppVersions {
  electron: string;
  chrome: string;
  node: string;
  platform: string;
}

export interface CelestiteApi {
  ping: (message: string) => Promise<string>;
  getVersions: () => Promise<AppVersions>;
}

export {};

declare global {
  interface Window {
    bankresanehDesktop?: {
      checkForUpdates?: () => Promise<{ ok?: boolean; started?: boolean; error?: string }>;
    };
  }
}

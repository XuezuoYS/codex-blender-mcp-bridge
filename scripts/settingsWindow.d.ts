declare global {
  interface Window {
    bridgePanelRequest?: (url: string, options?: RequestInit) => Promise<Response>
    preactCompat: typeof import('preact/compat')
  }
}
export {}

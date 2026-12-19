/** Smallest accepted per-call render budget. */
export const RENDER_TIMEOUT_MIN_MS = 1000

/** Largest accepted per-call render budget: 30 minutes. */
export const RENDER_TIMEOUT_MAX_MS = 1800000

/** How long a `background: true` call waits to confirm the render started. */
export const RENDER_START_TIMEOUT_MS = 3000

// Timeouts shared by more than one module (kept here so the modules don't import each other for a constant).

/** A reset that hangs (an app that never answers) fails like any other. */
export const APP_RESET_TIMEOUT_MS = 120_000;

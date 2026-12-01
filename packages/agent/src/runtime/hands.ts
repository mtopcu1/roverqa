// Moved to hands/ (one hands module for discovery and replay). This re-export keeps the old import path working so
// the existing tests run unchanged; a later cleanup removes it.

export type { BrowserPort as Hands } from '../hands/port.js';
export * from '../hands/port.js';

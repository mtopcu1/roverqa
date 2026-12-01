// @roverqa/control: API server, agent WebSocket hub, memory (SQLite + sqlite-vec), map derivation, job queue.
import { PROTOCOL_VERSION } from '@roverqa/shared';

export { Auth } from './auth.js';
export { BlobStore } from './blobs.js';
export { Control, type ControlOptions } from './context.js';
export { type Db, MIGRATIONS_DIR, migrate, openDb } from './db/migrate.js';
export { E5Embedder, type Embedder, HashEmbedder } from './embedder/index.js';
export { EventBus } from './events.js';
export { type FindingsFlow, noopFindingsFlow } from './findings/findings.js';
export { HealthService } from './health/service.js';
export { createApp } from './http/app.js';
export { MapEngine } from './map/engine.js';
export { DefaultMapProvider, type MapProvider } from './map/provider.js';
export { MATCHER_VERSION } from './map/state.js';
export { type RunningControl, startControl } from './server.js';
export { type Clock, ManualClock, systemClock } from './util/clock.js';

export const CONTROL_PROTOCOL_VERSION = PROTOCOL_VERSION;

// @roverqa/control: stub. The control session builds the API server, job queue, matcher and findings flow here.
import { PROTOCOL_VERSION } from '@roverqa/shared';

export { type Db, MIGRATIONS_DIR, migrate, openDb } from './db/migrate.js';

export const CONTROL_PROTOCOL_VERSION = PROTOCOL_VERSION;

// Agent-generated ids (decision D7) come from the shared generator, so agent and control ids look the same.
export { newId, ulid } from '@roverqa/shared';

export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}

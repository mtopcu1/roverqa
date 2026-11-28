// New projects that come without personas get the preset cast of ten (packages/shared/src/persona-presets.ts).
// Editable afterwards like any persona; existing projects are never changed.
import { type Persona, presetPersonas } from '@roverqa/shared';

/** A copy of the preset cast (callers may edit the result). */
export const defaultPersonas = (): Persona[] => presetPersonas();

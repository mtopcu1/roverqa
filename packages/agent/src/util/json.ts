// JSON inside a model's answer. Models wrap it in prose or code fences, add a note after it, or answer two objects;
// the first balanced value that parses wins, so text around it never turns a valid answer into "invalid".

export interface FirstJsonOptions {
  /** Also accept a top-level array (default: objects only). */
  arrays?: boolean;
}

/** The first JSON object (or array) in the text: a fenced block first, else the bare text. Undefined when none parses. */
export function firstJson(text: string, o: FirstJsonOptions = {}): unknown {
  for (const fenced of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    const v = scan(fenced[1] ?? '', o);
    if (v !== undefined) return v;
  }
  return scan(text, o);
}

function scan(text: string, o: FirstJsonOptions): unknown {
  const opens = o.arrays ? '{[' : '{';
  for (let start = 0; start < text.length; start++) {
    if (!opens.includes(text[start]!)) continue;
    const end = balancedEnd(text, start);
    // Never closes: the rest of the text is inside it (a cut-off answer). An inner object is not the answer.
    if (end < 0) return undefined;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // Prose with a brace, or a broken value: try the next opening.
    }
  }
  return undefined;
}

/** Index of the bracket that closes the one at `start` (strings and escapes respected), or -1 when it never closes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return i;
  }
  return -1;
}

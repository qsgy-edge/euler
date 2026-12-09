import { check, sha256 } from '../contracts.ts';

/** Decode the flat owner command without accepting multiple meanings for a field. */
export function parseResumeCommand(json: string): { input: string; relatedRunId: string; acceptDuplicateRisk: boolean } {
  const value = JSON.parse(json);
  check(value && Object.keys(value).sort().join(',') === 'acceptDuplicateRisk,input,relatedRunId'
    && typeof value.input === 'string' && typeof value.relatedRunId === 'string' && typeof value.acceptDuplicateRisk === 'boolean'
    && inspectPurgeJson(json).uniqueKeys, 'invalid-session-resume');
  return value;
}

export interface PurgeJsonNode {
  value: unknown;
  members?: [string, PurgeJsonNode][];
  shape: string;
  uniqueKeys: boolean;
}

// The caller has validated the raw JSON with JSON.parse. Walk its actual
// tokens: the decoded object alone loses repeated names and rounds numbers.
// Only complete original containers have a shape. Distinct object names may
// be reordered; occurrences of the same name and array elements stay ordered.
export function inspectPurgeJson(json: string): PurgeJsonNode {
  const stack: { array: boolean; members: [string, PurgeJsonNode][]; key: string | null }[] = [];
  let root: PurgeJsonNode | undefined;
  const append = (node: PurgeJsonNode) => {
    const parent = stack.at(-1);
    if (!parent) { root = node; return; }
    parent.members.push([parent.array ? String(parent.members.length) : parent.key!, node]);
    parent.key = null;
  };
  for (const match of json.matchAll(/"(?:\\.|[^"\\])*"|[\[\]{}]|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null/gu)) {
    const token = match[0];
    if (token === '{' || token === '[') { stack.push({ array: token === '[', members: [], key: null }); continue; }
    if (token === '}' || token === ']') {
      const { array, members } = stack.pop()!;
      const ordered = array ? members : [...members].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const shape = sha256(JSON.stringify([array ? 'array' : 'object', ordered.map(([key, child]) => [key, child.shape])]));
      const uniqueKeys = members.every(([, child]) => child.uniqueKeys)
        && (array || new Set(members.map(([key]) => key)).size === members.length);
      const value = array ? members.map(([, child]) => child.value) : Object.fromEntries(members.map(([key, child]) => [key, child.value]));
      append({ value, members, shape, uniqueKeys });
      continue;
    }
    const value: unknown = JSON.parse(token);
    const parent = stack.at(-1);
    if (parent && !parent.array && parent.key === null) { parent.key = value as string; continue; }
    const shape = sha256(typeof value === 'number' ? 'number:' + token : JSON.stringify(value));
    append({ value, shape, uniqueKeys: true });
  }
  return root!;
}

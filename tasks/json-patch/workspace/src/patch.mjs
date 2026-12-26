export class PatchError extends Error {
  constructor(message, index) {
    super(message);
    this.name = 'PatchError';
    this.index = index;
  }
}

export function applyPatch(document, operations) {
  for (const { op, path, value } of operations) {
    const keys = path.split('/').slice(1);
    const last = keys.pop();
    let target = document;
    for (const key of keys) target = target[key];
    if (op === 'add' || op === 'replace') target[last] = value;
    if (op === 'remove') delete target[last];
  }
  return document;
}

export class PatchError extends Error {
  constructor(message, index) {
    super(message);
    this.name = 'PatchError';
    this.index = index;
  }
}

// JSON.parse creates "__proto__" as an own property, so this copy is safe and exact for JSON data.
const clone = (value) => JSON.parse(JSON.stringify(value));
const isObject = (value) => typeof value === 'object' && value !== null;

// Plain assignment to "__proto__" would change the prototype.
const setOwn = (object, key, value) =>
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });

function parsePointer(pointer) {
  if (typeof pointer !== 'string') throw new Error('Pointer is missing or not a string');
  if (pointer === '') return [];
  if (pointer[0] !== '/' || /~(?![01])/.test(pointer)) throw new Error(`Malformed pointer: ${pointer}`);
  return pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function arrayIndex(key, max) {
  if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > max) throw new Error(`Bad array index: ${key}`);
  return Number(key);
}

function read(node, keys) {
  for (const key of keys) {
    if (Array.isArray(node)) node = node[arrayIndex(key, node.length - 1)];
    else if (isObject(node) && Object.hasOwn(node, key)) node = node[key];
    else throw new Error(`Path does not exist: ${key}`);
  }
  return node;
}

function add(root, keys, value) {
  if (keys.length === 0) return value;
  const parent = read(root, keys.slice(0, -1));
  const key = keys.at(-1);
  if (Array.isArray(parent)) parent.splice(key === '-' ? parent.length : arrayIndex(key, parent.length), 0, value);
  else if (isObject(parent)) setOwn(parent, key, value);
  else throw new Error('Parent is not an object or array');
  return root;
}

function remove(root, keys) {
  read(root, keys); // must exist
  if (keys.length === 0) return null;
  const parent = read(root, keys.slice(0, -1));
  if (Array.isArray(parent)) parent.splice(Number(keys.at(-1)), 1);
  else delete parent[keys.at(-1)];
  return root;
}

function replace(root, keys, value) {
  read(root, keys); // must exist
  if (keys.length === 0) return value;
  const parent = read(root, keys.slice(0, -1));
  if (Array.isArray(parent)) parent[Number(keys.at(-1))] = value;
  else setOwn(parent, keys.at(-1), value);
  return root;
}

function equal(a, b) {
  if (!isObject(a) || !isObject(b)) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function valueOf(operation) {
  if (!Object.hasOwn(operation, 'value') || operation.value === undefined) throw new Error('Missing value');
  return clone(operation.value);
}

function applyOne(root, operation) {
  if (!isObject(operation)) throw new Error('Operation must be an object');
  const path = parsePointer(operation.path);
  switch (operation.op) {
    case 'add': return add(root, path, valueOf(operation));
    case 'remove': return remove(root, path);
    case 'replace': return replace(root, path, valueOf(operation));
    case 'copy': return add(root, path, clone(read(root, parsePointer(operation.from))));
    case 'move': {
      const from = parsePointer(operation.from);
      if (from.length < path.length && from.every((key, i) => key === path[i])) throw new Error('Cannot move a value into itself');
      const value = read(root, from);
      return add(remove(root, from), path, value);
    }
    case 'test':
      if (!equal(read(root, path), valueOf(operation))) throw new Error('Test failed');
      return root;
    default: throw new Error(`Unknown operation: ${operation.op}`);
  }
}

export function applyPatch(document, operations) {
  let root = clone(document);
  operations.forEach((operation, index) => {
    try {
      root = applyOne(root, operation);
    } catch (error) {
      throw new PatchError(error.message, index);
    }
  });
  return root;
}

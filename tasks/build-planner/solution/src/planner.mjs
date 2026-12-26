import { PlanError } from './errors.mjs';

export function planBuild(graph, targets) {
  const needed = collect(graph, targets);
  const waiting = new Map(); // package -> number of dependencies not yet staged
  const dependents = new Map([...needed].map((name) => [name, []]));
  for (const name of needed) {
    const deps = new Set(graph[name]);
    waiting.set(name, deps.size);
    for (const dep of deps) dependents.get(dep).push(name);
  }

  const stages = [];
  let ready = [...needed].filter((name) => waiting.get(name) === 0);
  while (ready.length > 0) {
    stages.push(ready.sort());
    const next = [];
    for (const name of ready) {
      waiting.delete(name);
      for (const dependent of dependents.get(name)) {
        const left = waiting.get(dependent) - 1;
        waiting.set(dependent, left);
        if (left === 0) next.push(dependent);
      }
    }
    ready = next;
  }
  if (waiting.size > 0) {
    const cycle = findCycle(graph, waiting);
    throw new PlanError('CYCLE', `Circular dependency: ${cycle.slice(0, 20).join(' -> ')}`, { cycle });
  }
  return stages;
}

function collect(graph, targets) {
  const needed = new Set();
  const stack = [...targets];
  while (stack.length > 0) {
    const name = stack.pop();
    if (needed.has(name)) continue;
    if (!Object.hasOwn(graph, name)) throw new PlanError('UNKNOWN_PACKAGE', `Unknown package: ${name}`, { name });
    needed.add(name);
    for (const dep of graph[name]) stack.push(dep);
  }
  return needed;
}

// Every stuck package has a stuck dependency, so following them must revisit one.
function findCycle(graph, stuck) {
  const path = [];
  const position = new Map();
  let name = stuck.keys().next().value;
  while (!position.has(name)) {
    position.set(name, path.length);
    path.push(name);
    name = graph[name].find((dep) => stuck.has(dep));
  }
  const loop = path.slice(position.get(name));
  let smallest = 0;
  for (let i = 1; i < loop.length; i++) if (loop[i] < loop[smallest]) smallest = i;
  return [...loop.slice(smallest), ...loop.slice(0, smallest), loop[smallest]];
}

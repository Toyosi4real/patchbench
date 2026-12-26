export function planBuild(graph, targets) {
  const stages = [];
  const done = new Set();
  const visit = (name) => {
    if (done.has(name)) return;
    for (const dep of graph[name]) visit(dep);
    done.add(name);
    stages.push([name]);
  };
  for (const target of targets) visit(target);
  return stages;
}

`src/planner.mjs` decides the order in which packages are built. It loops forever on circular dependencies and builds one package at a time. Change `planBuild(graph, targets)` as follows; `src/errors.mjs` already has the error class to use.

- `graph` is a plain object that maps each package name to an array of the packages it depends on. Only its own keys count as packages. `targets` is an array of package names.
- Return an array of stages. Each stage is an alphabetically sorted array of packages (default string sort). A package goes in the earliest stage that comes after all of its dependencies. Include only the targets and what they need, each package once.
- If a target or a dependency is not in the graph, throw `new PlanError('UNKNOWN_PACKAGE', message, { name })`.
- If the needed packages contain a cycle, throw `new PlanError('CYCLE', message, { cycle })`. `cycle` lists the packages in dependency order, so each one depends on the next. It starts and ends with the same package, and starts at the alphabetically smallest package in that cycle. If there are several cycles, report any one. Cycles in parts of the graph that are not needed are not errors.
- An unknown package takes precedence over a cycle.
- Dependency chains can be 100,000 packages deep.

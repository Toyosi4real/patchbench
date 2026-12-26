import { parseFormula, shiftReferences } from './formula.mjs';
import { evaluate } from './evaluate.mjs';

const CELL = /^([A-Z]{1,2})([1-9]\d*)$/;

export class Sheet {
  #cells = new Map(); // name -> { input, tree?, needs? }
  #values = null; // all values, calculated when first needed after a change

  set(name, input) {
    if (!CELL.test(name)) throw new SyntaxError(`Invalid cell name: ${name}`);
    if (input === '') this.#cells.delete(name);
    else this.#cells.set(name, load(input));
    this.#values = null;
  }

  input(name) {
    return this.#cells.get(name)?.input ?? null;
  }

  get(name) {
    this.#values ??= calculate(this.#cells);
    return this.#values.get(name) ?? null;
  }

  insertRows(at, count) {
    this.#moveRows((row) => (row >= at ? row + count : row), (first, last) => [first >= at ? first + count : first, last >= at ? last + count : last]);
  }

  deleteRows(at, count) {
    const end = at + count; // the first row that stays
    const move = (row) => (row < at ? row : row >= end ? row - count : null);
    this.#moveRows(move, (first, last) => {
      const range = [move(first) ?? at, move(last) ?? at - 1];
      return range[0] <= range[1] ? range : null;
    });
  }

  #moveRows(moveRow, moveRange) {
    const moved = new Map();
    for (const [name, cell] of this.#cells) {
      const [, column, row] = CELL.exec(name);
      const target = moveRow(Number(row));
      if (target === null) continue;
      moved.set(column + target, cell.tree ? load(shiftReferences(cell.input, moveRow, moveRange)) : cell);
    }
    this.#cells = moved;
    this.#values = null;
  }
}

function load(input) {
  return typeof input === 'string' && input.startsWith('=') ? { input, ...parseFormula(input) } : { input };
}

/**
 * Tarjan's algorithm, without recursion. It yields groups of mutually dependent
 * cells, dependencies first, which gives both the cycles and a safe order of evaluation.
 */
function calculate(cells) {
  const values = new Map();
  const order = new Map(); // name -> visit number
  const low = new Map();
  const open = [];
  const isOpen = new Set();

  const finish = (name) => {
    const group = [];
    do { group.push(open.pop()); isOpen.delete(group.at(-1)); } while (group.at(-1) !== name);
    const cell = cells.get(name);
    if (group.length > 1 || cell.needs?.includes(name)) for (const member of group) values.set(member, '#CYCLE!');
    else values.set(name, cell.tree ? evaluate(cell.tree, values) : cell.input);
  };

  for (const root of cells.keys()) {
    if (order.has(root)) continue;
    const work = [{ name: root, next: 0 }];
    while (work.length > 0) {
      const frame = work.at(-1);
      const { name } = frame;
      if (frame.next === 0) {
        order.set(name, order.size);
        low.set(name, order.get(name));
        open.push(name);
        isOpen.add(name);
      }
      const needs = cells.get(name).needs ?? [];
      let child = null;
      while (frame.next < needs.length && child === null) {
        const need = needs[frame.next++];
        if (!cells.has(need)) continue;
        if (!order.has(need)) child = need;
        else if (isOpen.has(need)) low.set(name, Math.min(low.get(name), order.get(need)));
      }
      if (child !== null) {
        work.push({ name: child, next: 0 });
        continue;
      }
      work.pop();
      if (low.get(name) === order.get(name)) finish(name);
      if (work.length > 0) {
        const parent = work.at(-1).name;
        low.set(parent, Math.min(low.get(parent), low.get(name)));
      }
    }
  }
  return values;
}

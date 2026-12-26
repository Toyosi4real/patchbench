class FormulaError extends Error {
  constructor(value) {
    super(value);
    this.value = value;
  }
}

const ERRORS = new Set(['#REF!', '#VALUE!', '#DIV/0!', '#CYCLE!']);

const isError = (value) => ERRORS.has(value);

export function evaluate(tree, values) {
  try {
    return visit(tree, values) ?? 0;
  } catch (error) {
    if (error instanceof FormulaError) return error.value;
    throw error;
  }
}

const read = (name, values) => {
  const value = values.get(name) ?? null;
  if (isError(value)) throw new FormulaError(value);
  return value;
};

const toNumber = (value) => {
  if (value === null) return 0;
  if (typeof value !== 'number') throw new FormulaError('#VALUE!');
  return value;
};
const toText = (value) => (value === null ? '' : typeof value === 'boolean' ? String(value).toUpperCase() : String(value));

const OPERATORS = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => {
    if (b === 0) throw new FormulaError('#DIV/0!');
    return a / b;
  },
  '=': (a, b) => a === b,
  '<>': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
};

function visit(node, values) {
  switch (node.type) {
    case 'value': return node.value;
    case 'error': throw new FormulaError(node.value);
    case 'cell': return read(node.name, values);
    case 'negate': return -toNumber(visit(node.operand, values));
    case 'binary': {
      const convert = node.operator === '&' ? toText : toNumber;
      const left = convert(visit(node.left, values));
      const right = convert(visit(node.right, values));
      return node.operator === '&' ? left + right : OPERATORS[node.operator](left, right);
    }
    case 'call': return node.name === 'IF' ? choose(node.args, values) : aggregate(node, values);
  }
}

function choose([condition, whenTrue, whenFalse], values) {
  const test = visit(condition, values);
  const chosen = typeof test === 'boolean' ? test : toNumber(test) !== 0;
  return visit(chosen ? whenTrue : whenFalse, values);
}

function aggregate({ name, args }, values) {
  const numbers = [];
  for (const arg of args) {
    if (arg.type !== 'range') {
      numbers.push(toNumber(visit(arg, values)));
      continue;
    }
    for (const cell of arg.names) {
      const value = read(cell, values);
      if (typeof value === 'number') numbers.push(value);
    }
  }
  if (name === 'COUNT') return numbers.length;
  if (name === 'SUM') return numbers.reduce((a, b) => a + b, 0);
  if (numbers.length === 0) return 0;
  return numbers.reduce((a, b) => (name === 'MIN' ? Math.min(a, b) : Math.max(a, b)));
}

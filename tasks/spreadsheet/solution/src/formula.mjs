const TOKEN = /\s+|(?<number>\d+(?:\.\d+)?)|(?<text>"(?:[^"]|"")*")|(?<error>#REF!)|(?<cell>\$?[A-Z]{1,2}\$?[1-9]\d*)(?![A-Z0-9$.])|(?<name>[A-Z]+)|(?<symbol><>|<=|>=|[-+*\/&=<>(),:])/y;
const COMPARISONS = new Set(['=', '<>', '<', '<=', '>', '>=']);
const AGGREGATES = new Set(['SUM', 'MIN', 'MAX', 'COUNT']);

function tokenize(input) {
  const tokens = [];
  TOKEN.lastIndex = 1; // skip the leading "="
  while (TOKEN.lastIndex < input.length) {
    const start = TOKEN.lastIndex;
    const found = TOKEN.exec(input);
    if (!found) throw new SyntaxError(`Unexpected character at ${start} in ${input}`);
    const type = Object.keys(found.groups).find((key) => found.groups[key] !== undefined);
    if (type) tokens.push({ type, text: found[0], start, end: TOKEN.lastIndex });
  }
  return tokens;
}

const splitCell = (text) => {
  const [, column, dollar, row] = /^(\$?[A-Z]+)(\$?)(\d+)$/.exec(text);
  return { column, dollar, row: Number(row), name: `${column.replace('$', '')}${row}` };
};
const columnNumber = (column) => [...column.replace('$', '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const columnName = (n) => (n > 26 ? String.fromCharCode(64 + Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

/** Returns the syntax tree and the names of all cells the formula refers to. */
export function parseFormula(input) {
  const tokens = tokenize(input);
  const needs = new Set();
  let at = 0;
  const fail = () => { throw new SyntaxError(`Cannot parse ${input}`); };
  const isSymbol = (...symbols) => tokens[at]?.type === 'symbol' && symbols.includes(tokens[at].text);
  const expect = (symbol) => { if (!isSymbol(symbol)) fail(); at++; };

  const binary = (operand, ...symbols) => () => {
    let left = operand();
    while (isSymbol(...symbols)) left = { type: 'binary', operator: tokens[at++].text, left, right: operand() };
    return left;
  };
  const unary = () => {
    let negations = 0;
    while (isSymbol('-')) { at++; negations++; }
    let node = primary();
    while (negations-- > 0) node = { type: 'negate', operand: node };
    return node;
  };
  const product = binary(unary, '*', '/');
  const sum = binary(product, '+', '-');
  const joined = binary(sum, '&');
  const expression = () => {
    const left = joined();
    if (!isSymbol(...COMPARISONS)) return left;
    const node = { type: 'binary', operator: tokens[at++].text, left, right: joined() };
    if (isSymbol(...COMPARISONS)) fail();
    return node;
  };

  const primary = () => {
    const token = tokens[at++];
    switch (token?.type) {
      case 'number': return { type: 'value', value: Number(token.text) };
      case 'text': return { type: 'value', value: token.text.slice(1, -1).replaceAll('""', '"') };
      case 'error': return { type: 'error', value: token.text };
      case 'cell': {
        const { name } = splitCell(token.text);
        needs.add(name);
        return { type: 'cell', name };
      }
      case 'name': return call(token.text);
      case 'symbol':
        if (token.text === '(') {
          const node = expression();
          expect(')');
          return node;
        }
    }
    return fail();
  };

  const call = (name) => {
    if (name !== 'IF' && !AGGREGATES.has(name)) fail();
    expect('(');
    const args = [];
    do {
      if (args.length > 0) at++;
      args.push(AGGREGATES.has(name) && tokens[at]?.type === 'cell' && tokens[at + 1]?.text === ':' ? range() : expression());
    } while (isSymbol(','));
    expect(')');
    if (name === 'IF' && args.length !== 3) fail();
    return { type: 'call', name, args };
  };

  const range = () => {
    const first = splitCell(tokens[at].text);
    if (tokens[at + 2]?.type !== 'cell') fail();
    const last = splitCell(tokens[at + 2].text);
    at += 3;
    const [left, right] = [columnNumber(first.column), columnNumber(last.column)];
    if (left > right || first.row > last.row) fail();
    const names = [];
    for (let row = first.row; row <= last.row; row++) {
      for (let column = left; column <= right; column++) names.push(columnName(column) + row);
    }
    for (const name of names) needs.add(name);
    return { type: 'range', names };
  };

  const tree = expression();
  if (at < tokens.length) fail();
  return { tree, needs: [...needs] };
}

/** Rewrites only the references. All other text is copied unchanged. */
export function shiftReferences(input, moveRow, moveRange) {
  const tokens = tokenize(input);
  let output = '';
  let copied = 0;
  const replace = (from, to, text) => { output += input.slice(copied, from) + text; copied = to; };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'cell') continue;
    const first = splitCell(token.text);
    if (tokens[i + 1]?.text === ':') {
      const end = tokens[i + 2];
      const last = splitCell(end.text);
      const rows = moveRange(first.row, last.row);
      if (rows) {
        replace(token.start, token.end, first.column + first.dollar + rows[0]);
        replace(end.start, end.end, last.column + last.dollar + rows[1]);
      } else {
        replace(token.start, end.end, '#REF!');
      }
      i += 2;
    } else {
      const row = moveRow(first.row);
      replace(token.start, token.end, row === null ? '#REF!' : first.column + first.dollar + row);
    }
  }
  return output + input.slice(copied);
}

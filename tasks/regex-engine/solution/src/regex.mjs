// A backtracking matcher over a small instruction program. It tries choices in the
// same order as JavaScript, but remembers every state it has already tried. Without
// backreferences, whether a state can succeed does not depend on how it was reached,
// so a state that failed once is never worth trying again. That bounds the total work.

export function match(pattern, text) {
  const { code, groupCount } = compile(parse(pattern));
  return run(code, groupCount, text);
}

const DIGIT = [['0', '9']];
const WORD = [['a', 'z'], ['A', 'Z'], ['0', '9'], ['_', '_']];
const SPACE = [[' ', ' '], ['\t', '\r']]; // \t \n \v \f \r are consecutive
const SHORTHAND = { d: DIGIT, w: WORD, s: SPACE };
const CONTROL = { n: '\n', t: '\t' };

function parse(source) {
  let at = 0;
  let groups = 0;
  const fail = (message) => { throw new SyntaxError(`${message} in /${source}/`); };

  const alternatives = () => {
    const options = [sequence()];
    while (source[at] === '|') { at++; options.push(sequence()); }
    return options.length === 1 ? options[0] : { type: 'alt', options };
  };

  const sequence = () => {
    const items = [];
    while (at < source.length && source[at] !== '|' && source[at] !== ')') items.push(quantified());
    return { type: 'seq', items };
  };

  const quantified = () => {
    const firstGroup = groups + 1;
    const body = atom();
    const range = quantifier();
    if (!range) return body;
    if (body.type === 'start' || body.type === 'end') fail('Nothing to repeat');
    const lazy = source[at] === '?';
    if (lazy) at++;
    return { type: 'repeat', body, ...range, lazy, firstGroup, lastGroup: groups };
  };

  const quantifier = () => {
    const simple = { '*': [0, Infinity], '+': [1, Infinity], '?': [0, 1] }[source[at]];
    if (simple) { at++; return { min: simple[0], max: simple[1] }; }
    if (source[at] !== '{') return null;
    const found = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at, at + 40));
    if (!found) fail('Invalid quantifier');
    at += found[0].length;
    const min = Number(found[1]);
    const max = found[2] === undefined ? min : found[3] === '' ? Infinity : Number(found[3]);
    if (min > max) fail('Quantifier range out of order');
    return { min, max };
  };

  // Returns ranges for \d and friends, or a single character.
  const escape = () => {
    at++;
    if (at >= source.length) fail('Trailing backslash');
    const ch = source[at++];
    if (Object.hasOwn(SHORTHAND, ch)) return SHORTHAND[ch];
    if (Object.hasOwn(CONTROL, ch)) return CONTROL[ch];
    if (/[a-zA-Z0-9]/.test(ch)) fail('Unsupported escape');
    return ch;
  };

  const atom = () => {
    const ch = source[at];
    if (ch === '(') return group();
    if (ch === '[') return charClass();
    if (ch === '\\') {
      const value = escape();
      return { type: 'set', negated: false, ranges: typeof value === 'string' ? [[value, value]] : value };
    }
    if ('*+?{'.includes(ch)) fail('Nothing to repeat');
    at++;
    if (ch === '^') return { type: 'start' };
    if (ch === '$') return { type: 'end' };
    if (ch === '.') return { type: 'set', negated: true, ranges: [['\n', '\n'], ['\r', '\r']] };
    return { type: 'set', negated: false, ranges: [[ch, ch]] };
  };

  const group = () => {
    at++;
    let index = null;
    if (source[at] === '?') {
      if (source[at + 1] !== ':') fail('Unsupported group');
      at += 2;
    } else {
      index = ++groups;
    }
    const body = alternatives();
    if (source[at] !== ')') fail('Unclosed group');
    at++;
    return index === null ? { type: 'seq', items: [body] } : { type: 'group', index, body };
  };

  const charClass = () => {
    at++;
    const negated = source[at] === '^';
    if (negated) at++;
    const ranges = [];
    const member = () => {
      if (at >= source.length) fail('Unclosed class');
      return source[at] === '\\' ? escape() : source[at++];
    };
    while (source[at] !== ']') {
      const from = member();
      if (source[at] === '-' && at + 1 < source.length && source[at + 1] !== ']') {
        at++;
        const to = member();
        if (typeof from === 'string' && typeof to === 'string') {
          if (from > to) fail('Class range out of order');
          ranges.push([from, to]);
        } else {
          for (const part of [from, '-', to]) ranges.push(...(typeof part === 'string' ? [[part, part]] : part));
        }
      } else {
        ranges.push(...(typeof from === 'string' ? [[from, from]] : from));
      }
    }
    at++;
    return { type: 'set', negated, ranges };
  };

  const tree = alternatives();
  if (at < source.length) fail('Unmatched )');
  return { tree, groupCount: groups };
}

function compile({ tree, groupCount }) {
  const code = [];
  const emit = (instruction) => code.push(instruction) - 1;

  // `depth` is the number of enclosing repeats. Each depth has one flag that records
  // whether the current repetition has consumed anything yet.
  const visit = (node, depth) => {
    switch (node.type) {
      case 'set': emit({ op: 'set', negated: node.negated, ranges: node.ranges }); break;
      case 'start': case 'end': emit({ op: node.type }); break;
      case 'seq': for (const item of node.items) visit(item, depth); break;
      case 'group':
        emit({ op: 'save', slot: node.index * 2 });
        visit(node.body, depth);
        emit({ op: 'save', slot: node.index * 2 + 1 });
        break;
      case 'alt': {
        const jumps = [];
        node.options.forEach((option, i) => {
          if (i === node.options.length - 1) return visit(option, depth);
          const split = emit({ op: 'split', first: code.length + 1, second: 0 });
          visit(option, depth);
          jumps.push(emit({ op: 'jump', to: 0 }));
          code[split].second = code.length;
        });
        for (const jump of jumps) code[jump].to = code.length;
        break;
      }
      case 'repeat': repeat(node, depth);
    }
  };

  const repeat = (node, depth) => {
    const clear = () => { if (node.lastGroup >= node.firstGroup) emit({ op: 'clear', from: node.firstGroup * 2, to: node.lastGroup * 2 + 1 }); };
    // Required repetitions may be empty. Optional ones may not: JavaScript rejects them.
    for (let i = 0; i < node.min; i++) { clear(); visit(node.body, depth + 1); }
    const optional = () => {
      const split = emit({ op: 'split', first: 0, second: 0 });
      emit({ op: 'begin', bit: 1 << depth });
      clear();
      visit(node.body, depth + 1);
      emit({ op: 'progress', bit: 1 << depth });
      return split;
    };
    const splits = [];
    if (node.max === Infinity) {
      const split = optional();
      emit({ op: 'jump', to: split });
      splits.push(split);
    } else {
      for (let i = node.min; i < node.max; i++) splits.push(optional());
    }
    for (const split of splits) {
      const [enter, leave] = [split + 1, code.length];
      Object.assign(code[split], node.lazy ? { first: leave, second: enter } : { first: enter, second: leave });
    }
  };

  visit(tree, 0);
  emit({ op: 'match' });
  return { code, groupCount };
}

const accepts = (set, ch) => set.ranges.some(([from, to]) => ch >= from && ch <= to) !== set.negated;

function run(code, groupCount, text) {
  const tried = new Map(); // flags -> bitmap over (instruction, position)
  const width = text.length + 1;
  const firstVisit = (pc, pos, flags) => {
    let bitmap = tried.get(flags);
    if (!bitmap) tried.set(flags, bitmap = new Uint8Array(Math.ceil((code.length * width) / 8)));
    const id = pc * width + pos;
    if (bitmap[id >> 3] & (1 << (id & 7))) return false;
    bitmap[id >> 3] |= 1 << (id & 7);
    return true;
  };

  // `tried` is shared between starting points: a state that failed for one fails for all.
  for (let start = 0; start <= text.length; start++) {
    const slots = new Array((groupCount + 1) * 2).fill(undefined);
    const stack = [{ pc: 0, pos: start, flags: 0, slots }];
    while (stack.length > 0) {
      let { pc, pos, flags, slots: saved } = stack.pop();
      while (firstVisit(pc, pos, flags)) {
        const step = code[pc];
        if (step.op === 'match') {
          const groups = [text.slice(start, pos)];
          for (let g = 1; g <= groupCount; g++) groups.push(saved[g * 2 + 1] === undefined ? undefined : text.slice(saved[g * 2], saved[g * 2 + 1]));
          return { index: start, groups };
        }
        if (step.op === 'set') {
          if (pos === text.length || !accepts(step, text[pos])) break;
          pos++; pc++; flags = -1; // every open repetition has now consumed something
        } else if (step.op === 'split') {
          stack.push({ pc: step.second, pos, flags, slots: saved });
          pc = step.first;
        } else if (step.op === 'jump') {
          pc = step.to;
        } else if (step.op === 'save') {
          saved = saved.with(step.slot, pos); pc++;
        } else if (step.op === 'clear') {
          saved = saved.slice().fill(undefined, step.from, step.to + 1); pc++;
        } else if (step.op === 'begin') {
          flags &= ~step.bit; pc++;
        } else if (step.op === 'progress') {
          if (!(flags & step.bit)) break;
          pc++;
        } else if (step.op === 'start') {
          if (pos !== 0) break;
          pc++;
        } else {
          if (pos !== text.length) break;
          pc++;
        }
      }
    }
  }
  return null;
}

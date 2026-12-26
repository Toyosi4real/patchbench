const START = 0; // at the first character of a field
const PLAIN = 1;
const QUOTED = 2;
const CLOSED = 3; // just after a quote that may have closed the field

export class CsvParser {
  #delimiter;
  #state = START;
  #field = '';
  #row = [];
  #pendingCr = false; // saw \r, waiting to learn whether \n follows

  constructor({ delimiter = ',' } = {}) {
    this.#delimiter = delimiter;
  }

  push(chunk) {
    const rows = [];
    for (const ch of chunk) {
      if (this.#pendingCr) {
        this.#pendingCr = false;
        if (ch === '\n') {
          this.#finishRow(rows);
          continue;
        }
        this.#literal('\r');
      }
      this.#consume(ch, rows);
    }
    return rows;
  }

  end() {
    if (this.#pendingCr) {
      this.#pendingCr = false;
      this.#literal('\r');
    }
    if (this.#state === QUOTED) throw new SyntaxError('Unclosed quoted field');
    const rows = [];
    if (this.#state !== START || this.#row.length > 0) this.#finishRow(rows);
    return rows;
  }

  #consume(ch, rows) {
    if (this.#state === QUOTED) {
      if (ch === '"') this.#state = CLOSED;
      else this.#field += ch;
    } else if (this.#state === CLOSED && ch === '"') {
      this.#field += '"';
      this.#state = QUOTED;
    } else if (ch === this.#delimiter) {
      this.#finishField();
    } else if (ch === '\n') {
      this.#finishRow(rows);
    } else if (ch === '\r') {
      this.#pendingCr = true;
    } else if (ch === '"' && this.#state === START) {
      this.#state = QUOTED;
    } else {
      this.#literal(ch);
    }
  }

  #literal(ch) {
    if (this.#state === CLOSED) throw new SyntaxError('Unexpected text after a closing quote');
    this.#field += ch;
    this.#state = PLAIN;
  }

  #finishField() {
    this.#row.push(this.#field);
    this.#field = '';
    this.#state = START;
  }

  #finishRow(rows) {
    this.#finishField();
    rows.push(this.#row);
    this.#row = [];
  }
}

export class CsvParser {
  constructor({ delimiter = ',' } = {}) {
    this.delimiter = delimiter;
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop();
    return lines.map((line) => line.split(this.delimiter));
  }

  end() {
    return this.buffer ? [this.buffer.split(this.delimiter)] : [];
  }
}

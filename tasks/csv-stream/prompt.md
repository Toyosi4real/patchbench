`src/csv.mjs` only works on simple files. Imports break when a field is quoted, or when the network splits the data at an awkward place. Rewrite `CsvParser` so the result never depends on where the chunks are split.

- `new CsvParser({ delimiter = ',' })`, then `push(chunk)` any number of times, then `end()`. Both methods return an array of the rows completed by that call; each row is an array of strings.
- A row ends at `\n` or `\r\n`. A `\r` that is not followed by `\n` is ordinary data.
- A field whose first character is `"` is quoted. Inside it, delimiters and line breaks are data and `""` means one `"`. After the closing quote only a delimiter, a row ending or the end of input may follow; anything else throws a `SyntaxError`.
- A `"` that is not the first character of a field is ordinary data.
- An empty line is a row with one empty field. A row ending at the very end of the input does not create an extra row. Empty input gives no rows.
- `end()` throws a `SyntaxError` if a quoted field was never closed.

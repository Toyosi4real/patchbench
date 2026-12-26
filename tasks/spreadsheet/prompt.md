`src/sheet.mjs` is the start of a spreadsheet. Complete the `Sheet` class.

**Cells.** Names are one or two capital letters and a row number from 1, such as `A1` or `AB12`. `set(name, input)` stores a number, a text, or a formula if the text starts with `=`; `''` clears the cell. `get(name)` returns its current value: a number, a text, `true`, `false`, an error text, or `null` if empty. `input(name)` returns what was entered, or `null` if empty. A formula that cannot be parsed makes `set` throw a `SyntaxError` and leaves the cell as it was.

**Formulas.** Spaces between tokens are allowed.

- Numbers (`2`, `0.5`), texts (`"say ""hi"""` contains quotes), and cells, which may have `$` before the column, the row or both. The `$` has no effect here but must be preserved.
- From lowest to highest precedence: comparisons `= <> < <= > >=` (at most one per expression level, so `1<2<3` is a syntax error), `&` joining texts, `+ -`, `* /`, unary `-`, and parentheses. Binary operators group from the left.
- `SUM`, `MIN`, `MAX` and `COUNT` take one or more arguments, each an expression or a range like `A1:B3`. `IF(condition, then, else)` takes exactly three. Ranges are only allowed as direct arguments of the first four, and must run from top-left to bottom-right.

**Values.** An empty cell counts as 0 in arithmetic, comparisons and conditions, and as an empty text for `&`. `IF` passes a chosen empty cell on unchanged. A formula whose final result is an empty cell gives 0.

- Arithmetic and comparisons need numbers, otherwise the result is `#VALUE!`. Dividing by zero gives `#DIV/0!`.
- `&` turns numbers into text the way JavaScript does, and booleans into `TRUE` and `FALSE`.
- Within ranges, only numbers count; empty cells, texts and booleans are skipped. An argument that is not a range must be a number, or an empty cell, which counts as the number 0; otherwise the result is `#VALUE!`. `COUNT` counts the numbers. `MIN` and `MAX` of no numbers are 0.
- An `IF` condition is a boolean, or a number where only 0 is false; a text gives `#VALUE!`. An error in the branch that is not chosen is ignored.
- Any other use of an error value gives that error. If several are involved, the first in reading order wins; within a range, that is row by row. The left side of an operator is fully checked before the right side is looked at, including for `#VALUE!`.
- Every cell that is part of a circular reference has the value `#CYCLE!`, and so does nothing else, except by using such a cell. References in an `IF` count even if that branch is not chosen.

**Rows.** `insertRows(at, count)` adds empty rows before row `at`. `deleteRows(at, count)` removes rows starting at `at`. Cells below move, and formulas everywhere, as returned by `input`, are changed to keep pointing at the same cells. Everything else in a formula stays exactly as typed, including spaces.

- Inserting inside a range widens it. Inserting directly before its first row moves it, and directly after its last row leaves it alone.
- Deleting part of a range shrinks it. A reference to a deleted cell, or a range deleted completely, is replaced by `#REF!`. That is also valid in formulas, and its value is `#REF!`.

Sheets can contain chains of 20,000 cells that each depend on the one before.

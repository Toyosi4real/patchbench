Customers can enter their own search patterns, and one of them froze the server. `src/regex.mjs` must stop relying on the built-in `RegExp` and become a matcher whose running time cannot blow up.

`match(pattern, text)` finds the leftmost match and returns `{ index, groups }`, or `null`. `groups[0]` is the whole match and `groups[n]` is capture group `n`, or `undefined` if it did not take part.

Supported syntax:

- Literal characters, `.` (anything except `\n` and `\r`), `^` and `$` (only the very start and end of the text).
- Classes such as `[a-z_]` and `[^0-9]`. `\d`, `\w` and `\s` work inside and outside classes, with ASCII meanings: digits; letters, digits and `_`; space, `\t`, `\n`, `\r`, `\f` and `\v`.
- `\n` and `\t`, and a backslash before any character that is not a letter or digit, which makes it literal.
- Groups `( )` and `(?: )`, alternation `|` (alternatives may be empty), and quantifiers `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}`, each optionally lazy with a trailing `?`. Counts go up to 1000.
- `]` and `}` outside a class or quantifier are ordinary characters.

For every supported pattern the result, including every capture group, must be exactly what JavaScript's `RegExp` without flags gives. Note in particular how JavaScript treats groups inside a repeated group, and repetitions that match nothing.

Throw a `SyntaxError` for anything else: unbalanced parentheses, an unclosed class, a class range that is out of order, a quantifier with nothing to repeat (including after `^`, `$` or another quantifier), a `{` that does not begin a valid quantifier, `{n,m}` with `n > m`, a trailing backslash, an unsupported escape, or any other `(?`.

For a fixed pattern, time must grow in proportion to the length of the text, whether or not there is a match. Texts can be 20,000 characters long.

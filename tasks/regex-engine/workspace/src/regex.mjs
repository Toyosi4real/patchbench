export function match(pattern, text) {
  const found = new RegExp(pattern).exec(text);
  return found && { index: found.index, groups: [...found] };
}

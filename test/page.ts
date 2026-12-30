import vm from 'node:vm';

/** Just enough of a page to run the generated reports without a browser: elements, text, attributes and events. */
export class FakeNode {
  readonly tag: string;
  children: (FakeNode | string)[] = [];
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  className = '';
  hidden = false;
  checked = false;
  shown = false;
  #open = false;
  readonly #listeners = new Map<string, ((event: object) => void)[]>();
  constructor(tag: string) { this.tag = tag; }

  append(...nodes: (FakeNode | string)[]): void { this.children.push(...nodes); }
  replaceChildren(...nodes: (FakeNode | string)[]): void { this.children = nodes; }
  get textContent(): string { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set textContent(text: string) { this.children = [text]; }
  /** Results can hold anything a model wrote, so the reports must never build markup from them. */
  set innerHTML(_: string) { throw new Error('A report must add results as text, not as markup'); }
  setAttribute(name: string, value: unknown): void { this.attributes.set(name, String(value)); }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  addEventListener(type: string, fn: (event: object) => void): void { this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), fn]); }
  fire(type: string): void { for (const fn of this.#listeners.get(type) ?? []) fn({ target: this, clientX: 0, clientY: 0 }); }
  get open(): boolean { return this.#open; }
  set open(value: boolean) { if (value !== this.#open) { this.#open = value; this.fire('toggle'); } }
  showModal(): void { this.shown = true; }
  close(): void { this.shown = false; }
  getBoundingClientRect(): object { return { left: 0, bottom: 0, width: 0, height: 0 }; }

  /** Every element inside this one with the tag, in order. */
  all(tag: string): FakeNode[] {
    return this.children.flatMap((c) => (typeof c === 'string' ? [] : [...(c.tag === tag ? [c] : []), ...c.all(tag)]));
  }
}

export interface Page { byId(id: string): FakeNode; title: string }

/** Loads a generated report and runs its script. An error in the script, or an element it cannot find, is thrown. */
export function openPage(html: string): Page {
  const ids = new Map<string, FakeNode>();
  for (const [, tag, id] of html.matchAll(/<([a-z]\w*)\b[^>]*?\sid="([^"]+)"/g)) ids.set(id!, new FakeNode(tag!));
  const [, data] = /<script type="application\/json" id="data">([^]*?)<\/script>/.exec(html)!;
  ids.get('data')!.textContent = data!;
  const [, script] = /<script>([^]*?)<\/script>/.exec(html)!;
  const document = { title: '', getElementById: (id: string) => ids.get(id) ?? null, createElement: (tag: string) => new FakeNode(tag), createElementNS: (_: string, tag: string) => new FakeNode(tag) };
  vm.runInNewContext(script!, { document, Node: FakeNode, innerWidth: 1200, innerHeight: 800 });
  return {
    get title() { return document.title; },
    byId: (id) => { const node = ids.get(id); if (!node) throw new Error(`The page has no element #${id}`); return node; },
  };
}

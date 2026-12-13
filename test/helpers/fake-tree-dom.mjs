// A tree-shaped fake DOM: `<ul class="ol-tree|ol-sub">` of `<li class="ol-node">`.
// The outline dock and the sidebar folder tree are the same markup, and their key
// handler is the same function, so both tests build their trees with this rather
// than growing a second copy of it.
export class El {
  constructor(tag, cls) {
    this.tag = tag;
    this.cls = new Set(cls ? cls.split(' ').filter(Boolean) : []);
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.attrs = {};
    this.tabIndex = -1;
    this.focused = false;
  }
  get classList() {
    return {
      contains: c => this.cls.has(c),
      // Several at once, as the real classList takes them.
      add: (...c) => c.forEach(x => this.cls.add(x)),
      remove: (...c) => c.forEach(x => this.cls.delete(x)),
      toggle: (c, on) => { if (on === undefined ? !this.cls.has(c) : on) this.cls.add(c); else this.cls.delete(c); },
    };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(c) { c.parentElement = this; this.children.push(c); return c; }
  focus() { this.focused = true; }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  sib(d) {
    const p = this.parentElement;
    if (!p) return null;
    return p.children[p.children.indexOf(this) + d] || null;
  }
  get nextElementSibling() { return this.sib(1); }
  get previousElementSibling() { return this.sib(-1); }
  closest(sel) {
    const names = sel.split(/[\s>]+/).pop().replace(/^[.#]/, '');
    const kind = sel.trim().startsWith('.') ? 'class' : 'other';
    for (let n = this; n; n = n.parentElement) {
      if (kind === 'class' ? n.cls.has(names) : n.id === names) return n;
    }
    return null;
  }
  querySelector(sel) {
    if (sel === ':scope > .ol-sub') return this.children.find(c => c.cls.has('ol-sub')) || null;
    if (sel === '.ol-node' || sel === '.ol-node[tabindex="0"]') return this.querySelectorAll(sel)[0] || null;
    throw new Error('unsupported ' + sel);
  }
  querySelectorAll(sel) {
    const out = [];
    const want = sel.replace(/\[.*\]$/, '').replace(/^\./, '');
    const onlyTabZero = sel.includes('[tabindex="0"]');
    const walk = node => {
      for (const c of node.children) {
        if (c.cls.has(want) && (!onlyTabZero || c.tabIndex === 0)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

/** A row: `<li class="ol-node">` with a dataset and optional children group. */
export function row(id, cls = 'ol-node') {
  const li = new El('li', cls);
  li.dataset = { row: id };
  return li;
}

/** A group: `<ul class="ol-tree|ol-sub">`. */
export function group(cls = 'ol-tree') { return new El('ul', cls); }

/**
 * The key event the trees take, with the navigation callbacks recorded.
 * `acts.focus(li)` is what treeKeydown calls before `li.focus()`.
 */
export function keyEvent(key, target, currentTarget, extra = {}) {
  return {
    key,
    target,
    currentTarget,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...extra,
  };
}

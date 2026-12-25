'use strict';

// Only the controls used by panel-adjustments. No HTML parser, image fetches,
// browser timers or real observers. Tests explicitly trigger host changes.
class Element {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.events = {};
    this.attrs = new Map();
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      contains: name => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  addEventListener(name, fn) { this.events[name] = fn; }
  click() { this.events.click({ stopPropagation() {} }); }
  append(...items) { this.children.push(...items); }
  prepend(...items) { this.children.unshift(...items); }
  replaceChildren(...items) { this.children = items; }
  querySelector(selector) { return this.children.find(item => '.' + item.className === selector); }
}

function panelHost() {
  const elements = new Map();
  const document = {
    createElement: () => new Element(),
    getElementById: id => elements.get(id),
  };
  function add(id, childClass) {
    const element = document.createElement();
    elements.set(id, element);
    if (childClass) element.append(Object.assign(new Element(), { className: childClass }));
    return element;
  }
  return { document, add };
}

module.exports = { Element, panelHost };

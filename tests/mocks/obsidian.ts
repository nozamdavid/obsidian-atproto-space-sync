/**
 * Minimal Obsidian API mock for Vitest unit tests.
 */
import { vi } from "vitest";

export interface RequestUrlParam {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

export const requestUrl = vi.fn<
  (request: RequestUrlParam | string) => Promise<RequestUrlResponse>
>(async () => ({
  status: 200,
  headers: {},
  arrayBuffer: new ArrayBuffer(0),
  json: {},
  text: "{}"
}));

export class Notice {
  message: string;
  timeout?: number;
  hidden = false;

  constructor(message: string, timeout?: number) {
    this.message = message;
    this.timeout = timeout;
  }

  setMessage(message: string) {
    this.message = message;
    return this;
  }

  hide() {
    this.hidden = true;
  }
}

export class TAbstractFile {
  path: string;
  name: string;
  parent: TFolder | null = null;
  vault: unknown;

  constructor(path: string) {
    this.path = path;
    const parts = path.split("/");
    this.name = parts[parts.length - 1] ?? path;
  }
}

export class TFile extends TAbstractFile {
  stat: { ctime: number; mtime: number; size: number };
  basename: string;
  extension: string;

  constructor(path: string, mtime = Date.now(), size = 0) {
    super(path);
    this.stat = { ctime: mtime, mtime, size };
    const dotIdx = this.name.lastIndexOf(".");
    this.basename = dotIdx > 0 ? this.name.slice(0, dotIdx) : this.name;
    this.extension = dotIdx > 0 ? this.name.slice(dotIdx + 1) : "";
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  constructor(path: string, children: TAbstractFile[] = []) {
    super(path);
    this.children = children;
  }

  isRoot() {
    return this.path === "/" || this.path === "";
  }
}

export class MockElement {
  tagName: string;
  textContent = "";
  children: MockElement[] = [];
  classes = new Set<string>();
  attrs: Record<string, string> = {};
  onclick: ((ev?: unknown) => unknown) | null = null;
  disabled = false;

  constructor(tagName = "div") {
    this.tagName = tagName;
  }

  empty() {
    this.children = [];
    this.textContent = "";
  }

  setText(text: string) {
    this.textContent = text;
    return this;
  }

  addClass(cls: string) {
    this.classes.add(cls);
    return this;
  }

  removeClass(cls: string) {
    this.classes.delete(cls);
    return this;
  }

  createEl(tag: string, opts?: string | { text?: string; cls?: string; href?: string; attr?: Record<string, string> }) {
    const el = new MockElement(tag);
    if (typeof opts === "string") {
      el.addClass(opts);
    } else if (opts) {
      if (opts.text) el.setText(opts.text);
      if (opts.cls) el.addClass(opts.cls);
      if (opts.href) el.attrs.href = opts.href;
      if (opts.attr) Object.assign(el.attrs, opts.attr);
    }
    this.children.push(el);
    return el;
  }

  createDiv(opts?: string | { text?: string; cls?: string }) {
    return this.createEl("div", opts);
  }

  createSpan(opts?: string | { text?: string; cls?: string }) {
    return this.createEl("span", opts);
  }

  append(...nodes: MockElement[]) {
    this.children.push(...nodes);
  }
}

export class Modal {
  app: unknown;
  titleEl = new MockElement("div");
  contentEl = new MockElement("div");
  isOpen = false;

  constructor(app: unknown) {
    this.app = app;
  }

  setTitle(title: string) {
    this.titleEl.setText(title);
    return this;
  }

  setContent(content: string) {
    this.contentEl.setText(content);
    return this;
  }

  open() {
    this.isOpen = true;
    this.onOpen();
  }

  close() {
    this.isOpen = false;
    this.onClose();
  }

  onOpen() {}
  onClose() {}
}

export class Setting {
  settingEl = new MockElement("div");
  controlEl = new MockElement("div");

  constructor(_containerEl: unknown) {}

  setName(_name: string) {
    return this;
  }
  setDesc(_desc: string | DocumentFragment) {
    return this;
  }
  setHeading() {
    return this;
  }
  addText(cb: (text: {
    setPlaceholder: (p: string) => unknown;
    setValue: (v: string) => unknown;
    onChange: (fn: (v: string) => unknown) => unknown;
    inputEl: { type: string };
  }) => unknown) {
    const api = {
      inputEl: { type: "text" },
      setPlaceholder: () => api,
      setValue: () => api,
      onChange: () => api
    };
    cb(api);
    return this;
  }
  addTextArea(cb: (area: {
    setPlaceholder: (p: string) => unknown;
    setValue: (v: string) => unknown;
    onChange: (fn: (v: string) => unknown) => unknown;
  }) => unknown) {
    const api = {
      setPlaceholder: () => api,
      setValue: () => api,
      onChange: () => api
    };
    cb(api);
    return this;
  }
  addToggle(cb: (toggle: {
    setValue: (v: boolean) => unknown;
    onChange: (fn: (v: boolean) => unknown) => unknown;
  }) => unknown) {
    const api = {
      setValue: () => api,
      onChange: () => api
    };
    cb(api);
    return this;
  }
  addDropdown(cb: (dd: {
    addOption: (k: string, v: string) => unknown;
    setValue: (v: string) => unknown;
    onChange: (fn: (v: string) => unknown) => unknown;
  }) => unknown) {
    const api = {
      addOption: () => api,
      setValue: () => api,
      onChange: () => api
    };
    cb(api);
    return this;
  }
  addButton(cb: (btn: {
    setButtonText: (t: string) => unknown;
    setCta: () => unknown;
    setWarning: () => unknown;
    setDestructive: () => unknown;
    setDisabled: (d: boolean) => unknown;
    onClick: (fn: () => unknown) => unknown;
  }) => unknown) {
    const api = {
      setButtonText: () => api,
      setCta: () => api,
      setWarning: () => api,
      setDestructive: () => api,
      setDisabled: () => api,
      onClick: () => api
    };
    cb(api);
    return this;
  }
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl = new MockElement("div");

  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }

  display() {}
  update() {}
  hide() {}
}

export class Plugin {
  app: unknown;
  manifest: unknown;
  private _data: unknown = null;

  constructor(app: unknown, manifest: unknown) {
    this.app = app;
    this.manifest = manifest;
  }

  async loadData() {
    return this._data;
  }

  async saveData(data: unknown) {
    this._data = structuredClone(data);
  }

  addSettingTab(_tab: PluginSettingTab) {}
  addRibbonIcon(_icon: string, _title: string, _cb: () => unknown) {
    return new MockElement("div");
  }
  addStatusBarItem() {
    return new MockElement("div");
  }
  addCommand(_cmd: unknown) {}
  registerEvent(_ref: unknown) {}
  registerDomEvent(_el: unknown, _type: string, _cb: (...args: unknown[]) => unknown) {}
  registerObsidianProtocolHandler(_action: string, _handler: (params: Record<string, string>) => unknown) {}
}

export const Platform = {
  isDesktop: true,
  isMobile: false,
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false
};

export function setIcon(_el: unknown, _iconId: string) {}

export function debounce<T extends (...args: never[]) => unknown>(
  cb: T,
  _timeout?: number,
  _resetTimer?: boolean
): T & { cancel: () => void } {
  const fn = ((...args: Parameters<T>) => cb(...args)) as T & {
    cancel: () => void;
  };
  fn.cancel = () => {};
  return fn;
}

export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

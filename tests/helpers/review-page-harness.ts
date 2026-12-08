/**
 * Runs the built-in artifact review page's REAL inline script against a real ArtifactBrowserServer,
 * with a minimal fake DOM (no browser dependency). Enough of the DOM is modelled to drive the page the
 * way a reviewer does: switch parts/revisions, load the HTML iframe, receive postMessage events from
 * it, type a note and click Post. Every fetch and every postMessage sent into the iframe is recorded.
 */

type Listener = (ev: unknown) => void;

export interface FakeWindowProxy {
  readonly label: string;
  readonly sent: unknown[];
  postMessage(msg: unknown, targetOrigin: string): void;
}

export class FakeElement {
  id = "";
  className = "";
  textContent = "";
  value = "";
  href = "";
  target = "";
  rel = "";
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  onclick: ((ev?: unknown) => unknown) | null = null;
  contentWindow: FakeWindowProxy | null = null;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Listener[]>();
  private html = "";

  constructor(
    readonly tagName: string,
    private readonly harness: ReviewPageHarness,
  ) {}

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = value;
    this.children = [];
    const iframe = value.match(/<iframe class="html-preview" sandbox="([^"]*)" src="([^"]*)"><\/iframe>/);
    if (iframe) {
      const frame = new FakeElement("IFRAME", this.harness);
      frame.className = "html-preview";
      frame.setAttribute("sandbox", iframe[1]!);
      frame.setAttribute("src", iframe[2]!);
      frame.contentWindow = this.harness.newFrameWindow();
      this.children.push(frame);
      this.harness.frames.push(frame);
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  focus(): void {
    this.harness.document.activeElement = this;
  }
}

export interface RecordedFetch {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export class ReviewPageHarness {
  readonly frames: FakeElement[] = [];
  readonly fetches: RecordedFetch[] = [];
  readonly windowListeners = new Map<string, Listener[]>();
  readonly document: {
    activeElement: unknown;
    getElementById: (id: string) => FakeElement;
    createElement: (tag: string) => FakeElement;
    querySelector: (sel: string) => FakeElement | null;
    addEventListener: () => void;
    createRange: () => never;
  };
  private readonly byId = new Map<string, FakeElement>();
  private frameWindowSeq = 0;
  private pending: Promise<unknown>[] = [];

  constructor(
    private readonly baseUrl: string,
    private readonly pageUrl: string,
  ) {
    this.document = {
      activeElement: null,
      getElementById: (id) => {
        let el = this.byId.get(id);
        if (!el) {
          el = new FakeElement("DIV", this);
          el.id = id;
          this.byId.set(id, el);
        }
        return el;
      },
      createElement: (tag) => new FakeElement(tag.toUpperCase(), this),
      querySelector: (sel) => {
        if (sel !== "#viewer iframe.html-preview") throw new Error(`unsupported selector ${sel}`);
        return this.el("viewer").children.find((c) => c.tagName === "IFRAME") ?? null;
      },
      addEventListener: () => {},
      createRange: () => {
        throw new Error("createRange is not modelled");
      },
    };
  }

  /** Fetches the page HTML and runs its inline script. */
  async start(): Promise<string> {
    const html = await (await fetch(this.pageUrl)).text();
    const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    const url = new URL(this.pageUrl);
    const win = {
      addEventListener: (type: string, fn: Listener) => {
        const list = this.windowListeners.get(type) ?? [];
        list.push(fn);
        this.windowListeners.set(type, list);
      },
      getSelection: () => null,
      innerWidth: 1400,
    };
    const fakeFetch = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      this.fetches.push({
        url: input,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
      const p = fetch(`${this.baseUrl}${input}`, init as RequestInit);
      this.pending.push(p);
      return p;
    };
    new Function("document", "window", "location", "fetch", script)(
      this.document,
      win,
      { search: url.search },
      fakeFetch,
    );
    await this.settle();
    return html;
  }

  /** Waits for every in-flight page fetch and the page code that awaits it. */
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const batch = this.pending;
      this.pending = [];
      await Promise.allSettled(batch);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  newFrameWindow(): FakeWindowProxy {
    const sent: unknown[] = [];
    const label = `frame-window-${++this.frameWindowSeq}`;
    return { label, sent, postMessage: (msg) => sent.push(JSON.parse(JSON.stringify(msg))) };
  }

  el(id: string): FakeElement {
    return this.document.getElementById(id);
  }

  /** The iframe currently in the viewer (if any). */
  frame(): FakeElement | null {
    return this.document.querySelector("#viewer iframe.html-preview");
  }

  /** Simulates the iframe finishing a load (first load, or a later reload/navigation). */
  loadFrame(frame = this.frame()): void {
    if (!frame) throw new Error("no iframe");
    frame.dispatch("load");
  }

  /** The reviewer clicks inside the iframe (gives it focus), as happens before any real selection. */
  focusFrame(frame = this.frame()): void {
    this.document.activeElement = frame;
  }

  /** Delivers a `message` event to the page, as if posted by `source`. */
  postFromFrame(data: unknown, source: unknown = this.frame()?.contentWindow): void {
    for (const fn of this.windowListeners.get("message") ?? []) fn({ source, data, origin: "null" });
  }

  clickButton(containerId: string, text: string): void {
    const btn = this.el(containerId).children.find((c) => c.textContent === text);
    if (!btn?.onclick) throw new Error(`button "${text}" not found in #${containerId}`);
    btn.onclick({ stopPropagation: () => {} });
  }

  click(id: string): unknown {
    const fn = this.el(id).onclick;
    if (!fn) throw new Error(`#${id} has no click handler`);
    return fn({});
  }

  label(): string {
    return this.el("target-text").textContent;
  }

  status(): string {
    return this.el("status-msg").textContent;
  }

  annotatePosts(): RecordedFetch[] {
    return this.fetches.filter((f) => f.method === "POST" && f.url.endsWith("/annotate"));
  }

  /** Every message the page has posted into any iframe it created. */
  messagesToFrames(): unknown[] {
    return this.frames.flatMap((f) => f.contentWindow?.sent ?? []);
  }
}

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mockSetPostQueueAction = vi.fn();
const mockStoreState = {
  active: [],
  completed: [],
  failed: [],
  globalSpeed: 0,
  speedUnit: "MB/s" as const,
  setSpeedLimit: vi.fn(async () => undefined),
  pauseAllDownloads: vi.fn(async () => undefined),
  resumeAllDownloads: vi.fn(async () => undefined),
  clearCompletedDownloads: vi.fn(async () => undefined),
  engineStatus: "connected" as const,
  engineError: "",
  setAddDownloadOpen: vi.fn(),
  isClearCompletedOpen: false,
  setClearCompletedOpen: vi.fn(),
  stageBatch: vi.fn(),
  postQueueAction: "none" as const,
  setPostQueueAction: mockSetPostQueueAction,
  bandwidthSchedule: { enabled: false },
  downloadMetadata: {},
};

vi.mock("@/store", () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof mockStoreState) => unknown) => selector(mockStoreState),
    { getState: () => mockStoreState }
  ),
}));

vi.mock("@/lib/aria2Client", () => ({
  aria2Client: {
    getGlobalOption: vi.fn(async () => ({})),
  },
}));

vi.mock("@/lib/platform", () => ({
  isTauri: () => false,
}));

// Minimal hook harness to drive interactive state transitions in Vitest's node environment.
let hookHarnessActive = false;
let stateSlots: unknown[] = [];
let stateCursor = 0;
let refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!hookHarnessActive) {
        return actual.useState(initial);
      }
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = stateSlots[idx] as T;
        stateSlots[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      if (!hookHarnessActive) {
        return actual.useRef(initial);
      }
      const idx = refCursor++;
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial };
      }
      return refSlots[idx] as React.RefObject<T>;
    },
    useEffect: (effect: React.EffectCallback, deps?: React.DependencyList) => {
      if (!hookHarnessActive) {
        return actual.useEffect(effect, deps);
      }
    },
  };
});

import { DashboardHeader, getNextMenuFocusIndex } from "./dashboard-header";

interface ElementLike {
  type?: unknown;
  props?: Record<string, unknown>;
}

function findElements(
  node: unknown,
  predicate: (el: ElementLike) => boolean,
  results: ElementLike[] = []
): ElementLike[] {
  if (!node || typeof node !== "object") return results;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, results);
    return results;
  }
  const el = node as ElementLike;
  if (predicate(el)) results.push(el);
  if (el.props && "children" in el.props) {
    findElements(el.props.children, predicate, results);
  }
  return results;
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(textContent).join("");
  const el = node as ElementLike;
  return el.props && "children" in el.props ? textContent(el.props.children) : "";
}

function renderInteractive(): ElementLike {
  stateCursor = 0;
  refCursor = 0;
  hookHarnessActive = true;
  try {
    return DashboardHeader() as unknown as ElementLike;
  } finally {
    hookHarnessActive = false;
  }
}

describe("DashboardHeader stacking and dropdown menus", () => {
  beforeEach(() => {
    stateSlots = [];
    refSlots = [];
    stateCursor = 0;
    refCursor = 0;
    mockSetPostQueueAction.mockClear();
  });

  it("renders <header> with z-40 so menus stack above <main> and details panel", () => {
    const html = renderToStaticMarkup(<DashboardHeader />);
    const headerMatch = html.match(/<header[^>]*class="([^"]*)"/);
    expect(headerMatch).not.toBeNull();
    const classes = headerMatch?.[1].split(/\s+/) ?? [];
    expect(classes).toContain("relative");
    expect(classes).toContain("z-40");
  });

  it("computes wrapped menu focus indices for keyboard navigation", () => {
    expect(getNextMenuFocusIndex("ArrowDown", -1, 4)).toBe(0);
    expect(getNextMenuFocusIndex("ArrowDown", 0, 4)).toBe(1);
    expect(getNextMenuFocusIndex("ArrowDown", 3, 4)).toBe(0);
    expect(getNextMenuFocusIndex("ArrowUp", -1, 4)).toBe(3);
    expect(getNextMenuFocusIndex("ArrowUp", 0, 4)).toBe(3);
    expect(getNextMenuFocusIndex("ArrowUp", 2, 4)).toBe(1);
    expect(getNextMenuFocusIndex("Home", 3, 4)).toBe(0);
    expect(getNextMenuFocusIndex("End", 0, 4)).toBe(3);
    expect(getNextMenuFocusIndex("Enter", 1, 4)).toBeNull();
    expect(getNextMenuFocusIndex("ArrowDown", 0, 0)).toBeNull();
  });

  it("opens opaque bg-popover Queue and When Done menus mutually exclusively and selects Notify", () => {
    let tree = renderInteractive();

    const getQueueTrigger = (root: ElementLike) =>
      findElements(root, (el) => el.props?.["aria-label"] === "Import or export queue")[0];
    const getWhenDoneTrigger = (root: ElementLike) =>
      findElements(root, (el) => el.props?.["aria-label"] === "Action when downloads finish")[0];
    const getMenus = (root: ElementLike) =>
      findElements(root, (el) => el.props?.role === "menu");

    expect(getMenus(tree)).toHaveLength(0);

    // Open Queue menu
    (getQueueTrigger(tree).props?.onClick as () => void)();
    tree = renderInteractive();
    let menus = getMenus(tree);
    expect(menus).toHaveLength(1);
    const queueMenuClasses = String(menus[0].props?.className ?? "").split(/\s+/);
    expect(queueMenuClasses).toContain("bg-popover");
    expect(queueMenuClasses).toContain("text-popover-foreground");
    expect(queueMenuClasses).toContain("border");
    expect(queueMenuClasses).toContain("border-border");
    expect(queueMenuClasses).toContain("shadow-xl");
    expect(textContent(menus[0])).toContain("Import Queue");

    // Opening When Done closes Queue menu
    (getWhenDoneTrigger(tree).props?.onClick as () => void)();
    tree = renderInteractive();
    menus = getMenus(tree);
    expect(menus).toHaveLength(1);
    const whenDoneMenuClasses = String(menus[0].props?.className ?? "").split(/\s+/);
    expect(whenDoneMenuClasses).toContain("bg-popover");
    expect(whenDoneMenuClasses).toContain("text-popover-foreground");
    expect(whenDoneMenuClasses).toContain("border");
    expect(whenDoneMenuClasses).toContain("border-border");
    expect(whenDoneMenuClasses).toContain("shadow-xl");
    expect(textContent(menus[0])).toContain("When Done");
    expect(textContent(menus[0])).not.toContain("Import Queue");

    // Clicking Notify invokes setPostQueueAction("notify") and closes the menu
    const notifyOption = findElements(
      menus[0],
      (el) => el.props?.role === "menuitemradio" && textContent(el).includes("Notify")
    )[0];
    expect(notifyOption).toBeDefined();
    (notifyOption.props?.onClick as () => void)();

    tree = renderInteractive();
    expect(mockSetPostQueueAction).toHaveBeenCalledTimes(1);
    expect(mockSetPostQueueAction).toHaveBeenCalledWith("notify");
    expect(getMenus(tree)).toHaveLength(0);

    const statusNotice = findElements(tree, (el) => el.props?.role === "status")[0];
    expect(textContent(statusNotice)).toBe("When done: Notify");
  });
});

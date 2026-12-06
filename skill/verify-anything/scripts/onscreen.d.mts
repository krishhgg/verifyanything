// Types for onscreen.mjs. Copy this file next to it in a TypeScript repo.

/** What the helper needs from a Playwright Locator, from @playwright/test, playwright, or playwright-core. */
export interface OnScreenLocator {
  evaluate(fn: any, arg?: any): Promise<any>;
  page(): {
    viewportSize(): { width: number; height: number } | null;
    setViewportSize(size: { width: number; height: number }): Promise<void>;
    mouse: { click(x: number, y: number): Promise<void> };
  };
}

export interface OnScreenOptions {
  /** true (default): scroll the page and overflow: auto boxes as a person does. false: everything at its start. */
  scroll?: boolean;
  /** Accept a disabled control. By default a disabled control fails. */
  allowDisabled?: boolean;
  /**
   * Smallest width and height in CSS px (default 24, WCAG 2.2's minimum target). The check applies 2.5.8's
   * Inline, User agent control, and Spacing exceptions itself. Lower it only for Equivalent or Essential,
   * which a page cannot show.
   */
  minSize?: number;
}

export interface OnScreenResult {
  ok: boolean;
  /** What stops a person seeing or pressing the control, one sentence each. */
  problems: string[];
  /** Boxes a person cannot scroll that something had scrolled, which the check put back. */
  reset: string[];
  /** The control's centre in the window, where pressOnScreen clicks. */
  centre: { x: number; y: number };
  viewport: { width: number; height: number };
  topFrame: boolean;
}

/** The smallest width and height of a control, in CSS px: WCAG 2.2's minimum target size (2.5.8). */
export const MIN_SIZE: number;

/** Under this width or height, in CSS px, a control fails whatever is around it: a person can hardly see it. */
export const MIN_VISIBLE: number;

export const VIEWPORTS: Readonly<Record<"desktop" | "phone", Readonly<{ width: number; height: number }>>>;

export function checkOnScreen(locator: OnScreenLocator, options?: OnScreenOptions): Promise<OnScreenResult>;

export function expectOnScreen(
  locator: OnScreenLocator,
  options?: OnScreenOptions & { viewports?: Record<string, { width: number; height: number }> },
): Promise<Array<OnScreenResult & { label: string }>>;

export function pressOnScreen(locator: OnScreenLocator, options?: OnScreenOptions): Promise<OnScreenResult>;

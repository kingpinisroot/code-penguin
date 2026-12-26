// A handle that resizes a panel by pointer, keyboard or double-click, along either axis.

export interface SplitterOptions {
  handle: HTMLElement;
  /** "horizontal" changes a width, "vertical" a height. */
  axis: "horizontal" | "vertical";
  /** 1 when the panel is left of or above its handle, -1 when it is right of or below it. */
  direction: 1 | -1;
  /** The size without a saved one, and after a double-click. Read each time, as it may depend on the window. */
  defaultSize(): number;
  limits(): { min: number; max: number };
  /** Shows a size. Also runs for window changes, so it must not save. */
  apply(size: number): void;
  /** Saves the size the user chose. */
  save(size: number): void;
  /**
   * Elements that have the `resizing` class during a pointer drag. The native browser view paints
   * above the page and would take the pointer, so include an ancestor of `#browser-viewport`, such
   * as `#workbench`, when the drag can reach it.
   */
  resizing: readonly HTMLElement[];
  /** Distance of one arrow key press in px. */
  step?: number;
}

export interface Splitter {
  /** Fits the preferred size into the current limits. Call it when the window or a neighbour changes. */
  resize(): void;
  /** Takes over a saved size, or the default one without it. Does not save. */
  restore(saved?: number | null): void;
  /** Removes the listeners and ends a drag without saving it. */
  destroy(): void;
}

/**
 * Only drags, keys and double-clicks save. A smaller window shows a smaller panel but keeps the
 * preferred size, which returns with the room for it.
 */
export function mountSplitter({ handle, axis, direction, defaultSize, limits, apply, save, resizing, step = 24 }: SplitterOptions): Splitter {
  const horizontal = axis === "horizontal";
  const shell = handle.closest(".shell");
  const listeners = new AbortController();
  const { signal } = listeners;
  let preferred: number | undefined; // undefined follows defaultSize()
  let shown = 0;
  let drag: { pointerId: number; offset: number; start: number; size: number } | undefined;

  function show(wanted: number): number {
    const { min, max } = limits();
    shown = Math.round(Math.max(min, Math.min(max, wanted)));
    handle.setAttribute("aria-valuemin", String(Math.round(min)));
    handle.setAttribute("aria-valuemax", String(Math.round(max)));
    handle.setAttribute("aria-valuenow", String(shown));
    apply(shown);
    return shown;
  }
  const resize = () => { show(drag?.size ?? preferred ?? defaultSize()); };
  function choose(size: number) {
    preferred = size;
    save(size);
  }

  const pointer = (event: PointerEvent) => direction * (horizontal ? event.clientX : event.clientY);
  function endDrag() {
    const ended = drag;
    drag = undefined;
    if (!ended) return;
    for (const element of resizing) element.classList.remove("resizing");
    shell?.classList.remove("is-resizing");
    return ended;
  }

  // The separator's own line runs across the axis it moves along.
  handle.setAttribute("aria-orientation", horizontal ? "vertical" : "horizontal");
  handle.title = "Drag to resize · Double-click to reset";
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag) return;
    drag = { pointerId: event.pointerId, offset: shown - pointer(event), start: shown, size: shown };
    handle.setPointerCapture(event.pointerId);
    for (const element of resizing) element.classList.add("resizing");
    shell?.classList.add("is-resizing");
  }, { signal });
  handle.addEventListener("pointermove", (event) => {
    if (drag?.pointerId === event.pointerId) drag.size = show(pointer(event) + drag.offset);
  }, { signal });
  // Follows pointerup and pointercancel alike.
  handle.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    const { start, size } = endDrag()!;
    if (size !== start) choose(size);
    else resize();
  }, { signal });
  handle.addEventListener("dblclick", () => {
    choose(defaultSize());
    resize();
  }, { signal });
  handle.addEventListener("keydown", (event) => {
    const [less, more] = horizontal ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    const { min, max } = limits();
    const next = event.key === less ? shown - step * direction : event.key === more ? shown + step * direction
      : event.key === "Home" ? min : event.key === "End" ? max : undefined;
    if (next === undefined || drag) return;
    event.preventDefault();
    const before = shown;
    if (show(next) !== before) choose(shown);
  }, { signal });

  return {
    resize,
    restore(saved) {
      preferred = typeof saved === "number" && Number.isFinite(saved) && saved > 0 ? saved : undefined;
      resize();
    },
    destroy() {
      listeners.abort();
      endDrag();
    },
  };
}

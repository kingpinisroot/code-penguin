const DURATIONS = { normal: 1, long: 12 / 4.5, manual: Infinity };
const STORAGE_KEY = "penguin.messageDuration";

type Duration = keyof typeof DURATIONS;
export type NoticeSeverity = "error" | "warning" | "success" | "info";

interface DismissTimer {
  pause(): void;
  resume(): void;
  stop(): void;
  start(ms: number): void;
}

interface NoticesOptions {
  $: {
    (id: "message-duration"): HTMLSelectElement;
    (id: "alert" | "toasts"): HTMLElement;
  };
  el(tag: "div" | "span", text?: string, cls?: string): HTMLElement;
  button(label: string, action: () => void, cls?: string): HTMLButtonElement;
  icon(name: string): SVGElement;
}

/** Dismiss `node` after `start(ms)`, except while hovered, focused, or hidden. */
function dismissTimer(node: HTMLElement, dismiss: () => void, timers: Set<DismissTimer>): DismissTimer {
  let remaining = Infinity;
  let started: number;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, remaining - (performance.now() - started));
  }
  function resume() {
    if (timer || remaining === Infinity || document.hidden || node.matches(":hover, :focus-within")) return;
    started = performance.now();
    timer = setTimeout(() => { timer = undefined; timers.delete(control); dismiss(); }, remaining);
  }
  function stop() {
    clearTimeout(timer);
    timer = undefined;
    remaining = Infinity;
    timers.delete(control);
  }
  const control: DismissTimer = {
    pause,
    resume,
    stop,
    start(ms) {
      stop();
      remaining = ms;
      if (remaining !== Infinity) timers.add(control);
      resume();
    },
  };
  node.addEventListener("mouseenter", pause);
  node.addEventListener("mouseleave", resume);
  node.addEventListener("focusin", pause);
  node.addEventListener("focusout", resume);
  return control;
}

/** The error banner (#alert), the status toasts (#toasts) and how long both stay. */
export function mountNotices({ $, el, button, icon }: NoticesOptions): (message?: string, severity?: NoticeSeverity) => void {
  let duration: Duration = "normal";
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (Object.hasOwn(DURATIONS, saved!)) duration = saved as Duration;
  } catch { /* Private window. */ }
  $("message-duration").value = duration;
  $("message-duration").onchange = () => {
    duration = $("message-duration").value as Duration;
    try { localStorage.setItem(STORAGE_KEY, duration); }
    catch { return notice("Message duration applies only in this window.", "warning"); }
    notice("Messages now stay this long.", "success");
  };

  const timers = new Set<DismissTimer>();
  const toastTimers = new WeakMap<Element, DismissTimer>();
  document.addEventListener("visibilitychange", () => {
    for (const timer of timers) {
      if (document.hidden) timer.pause();
      else timer.resume();
    }
  });

  const alert = $("alert");
  // Hiding keeps the text: integrations read the last status from the banner.
  const hideAlert = () => { alert.hidden = true; };
  const alertTimer = dismissTimer(alert, hideAlert, timers);
  (alert.lastElementChild as HTMLElement).onclick = hideAlert;
  // Chat switches and new runs hide the banner directly.
  new MutationObserver(() => { if (alert.hidden) alertTimer.stop(); })
    .observe(alert, { attributes: true, attributeFilter: ["hidden"] });

  function notice(message?: string, severity: NoticeSeverity = "error"): void {
    if (!message) return;
    if (severity === "error") {
      alert.firstElementChild!.textContent = message;
      alert.hidden = false;
      alertTimer.start(10_000 * DURATIONS[duration]);
      return;
    }
    // Keep the last status readable to existing desktop integrations without replacing a visible error.
    if (alert.hidden) alert.firstElementChild!.textContent = message;
    const tray = $("toasts");
    const toast = el("div", undefined, "toast");
    toast.dataset.severity = severity;
    const timer = dismissTimer(toast, dismiss, timers);
    toastTimers.set(toast, timer);
    function dismiss() {
      timer.stop();
      toast.remove();
    }
    const close = button("", dismiss, "icon");
    close.ariaLabel = "Dismiss notification";
    close.append(icon("close"));
    toast.append(icon(severity === "success" ? "check" : severity === "warning" ? "warning" : "chat"), el("span", message), close);
    if (tray.childElementCount >= 3) {
      const evicted = tray.querySelector(".toast:not(:hover, :focus-within)");
      if (evicted) {
        toastTimers.get(evicted)?.stop();
        evicted.remove();
      }
    }
    tray.append(toast);
    timer.start((severity === "warning" ? 8000 : 4500) * DURATIONS[duration]);
  }
  return notice;
}

const DURATIONS = { normal: 1, long: 12 / 4.5, manual: Infinity };
const STORAGE_KEY = "penguin.messageDuration";

/** Dismiss `node` after `start(ms)`, except while it is hovered or holds the focus. */
function dismissTimer(node, dismiss) {
  let remaining = Infinity;
  let started;
  let timer;
  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    remaining -= performance.now() - started;
  }
  function resume() {
    if (timer || remaining === Infinity || node.matches(":hover, :focus-within")) return;
    started = performance.now();
    timer = setTimeout(() => { timer = undefined; dismiss(); }, remaining);
  }
  function stop() {
    clearTimeout(timer);
    timer = undefined;
    remaining = Infinity;
  }
  node.addEventListener("mouseenter", pause);
  node.addEventListener("mouseleave", resume);
  node.addEventListener("focusin", pause);
  node.addEventListener("focusout", resume);
  return { stop, start(ms) { stop(); remaining = ms; resume(); } };
}

/** The error banner (#alert), the status toasts (#toasts) and how long both stay. */
export function mountNotices({ $, el, button, icon }) {
  let duration = "normal";
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (Object.hasOwn(DURATIONS, saved)) duration = saved;
  } catch { /* Private window. */ }
  $("message-duration").value = duration;
  $("message-duration").onchange = () => {
    duration = $("message-duration").value;
    try { localStorage.setItem(STORAGE_KEY, duration); }
    catch { return notice("Message duration applies only in this window.", "warning"); }
    notice("Messages now stay this long.", "success");
  };

  const alert = $("alert");
  // Hiding keeps the text: integrations read the last status from the banner.
  const hideAlert = () => { alert.hidden = true; };
  const alertTimer = dismissTimer(alert, hideAlert);
  alert.lastElementChild.onclick = hideAlert;
  // Chat switches and new runs hide the banner directly.
  new MutationObserver(() => { if (alert.hidden) alertTimer.stop(); })
    .observe(alert, { attributes: true, attributeFilter: ["hidden"] });

  function notice(message, severity = "error") {
    if (!message) return;
    if (severity === "error") {
      alert.firstElementChild.textContent = message;
      alert.hidden = false;
      alertTimer.start(10_000 * DURATIONS[duration]);
      return;
    }
    // Keep the last status readable to existing desktop integrations without replacing a visible error.
    if (alert.hidden) alert.firstElementChild.textContent = message;
    const tray = $("toasts");
    const toast = el("div", undefined, "toast");
    toast.dataset.severity = severity;
    const timer = dismissTimer(toast, dismiss);
    function dismiss() {
      timer.stop();
      toast.remove();
    }
    const close = button("", dismiss, "icon");
    close.ariaLabel = "Dismiss notification";
    close.append(icon("close"));
    toast.append(icon(severity === "success" ? "check" : severity === "warning" ? "warning" : "chat"), el("span", message), close);
    if (tray.childElementCount >= 3) tray.querySelector(".toast:not(:hover, :focus-within)")?.remove();
    tray.append(toast);
    timer.start((severity === "warning" ? 8000 : 4500) * DURATIONS[duration]);
  }
  return notice;
}

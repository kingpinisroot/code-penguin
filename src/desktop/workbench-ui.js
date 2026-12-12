import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import elixir from "highlight.js/lib/languages/elixir";
import haskell from "highlight.js/lib/languages/haskell";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";

const bytes = (size) => size < 1024 ? `${size} B` : size < 1048576
  ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1048576).toFixed(1)} MiB`;

function failureText({ code, message, details }) {
  if (code === "binary_file") return `Binary file · ${bytes(details.size)}. Only UTF-8 text can be previewed.`;
  if (code === "file_too_large") return `File size ${bytes(details.size)} exceeds the ${bytes(details.limit)} preview limit.`;
  if (code === "not_a_git_repository") return "This workspace is not a Git repository.";
  return message;
}

export function mountWorkbench({ $, el, button, icon, request, hljs, transientMenus }) {
  for (const [name, grammar] of Object.entries({ dart, dockerfile, elixir, haskell, protobuf, scala })) {
    hljs.registerLanguage(name, grammar);
  }
  const panel = $("workbench");
  const toggle = $("workbench-toggle");
  const tabs = [...panel.querySelectorAll('[role="tab"]')];
  const browser = mountBrowser($, transientMenus);
  const views = { files: explorer("files"), diffs: explorer("diffs") };
  let active = "files";
  let project;

  function activate(name) {
    active = name;
    for (const tab of tabs) {
      const selected = tab.id === `tab-${name}`;
      tab.ariaSelected = String(selected);
      tab.tabIndex = selected ? 0 : -1;
      $(tab.getAttribute("aria-controls")).hidden = !selected;
    }
    views[name]?.load();
    browser.layout();
  }

  function setOpen(open) {
    panel.hidden = !open;
    toggle.ariaExpanded = String(open);
    if (open) activate(active);
    else {
      browser.layout();
      toggle.focus();
    }
  }
  toggle.onclick = () => setOpen(panel.hidden);
  $("workbench-close").onclick = () => setOpen(false);
  tabs.forEach((tab, index) => {
    tab.onclick = () => activate(tab.id.slice(4));
    tab.onkeydown = (event) => {
      const next = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    };
  });
  installSplitter(panel, $("workbench-splitter"), browser.layout);

  // The pending node belongs to a single request. Closing a preview, refreshing
  // a list or switching projects detaches it, including nested folder requests.
  async function loadInto(target, endpoint, query, render) {
    const pending = el("p", "Loading…", "wb-note");
    target.replaceChildren(pending);
    if (!project) {
      pending.textContent = "Choose a project to browse its workspace.";
      return;
    }
    const params = new URLSearchParams({ projectId: project.id, ...query });
    try {
      const data = await request(`/api/${endpoint}?${params}`);
      if (!pending.isConnected || data.projectId !== project?.id) return;
      pending.replaceWith(render(data));
    } catch (error) {
      pending.textContent = failureText(error);
      pending.classList.add("wb-error");
    }
  }

  function explorer(name) {
    const root = $(`panel-${name}`);
    const heading = root.querySelector(".wb-heading");
    const list = root.querySelector(".wb-list");
    const viewer = root.querySelector(".wb-viewer");
    const pathLabel = root.querySelector(".wb-path");
    const content = root.querySelector(".wb-content");
    const expand = $(`${name}-expand`);
    const files = name === "files";

    function showList(show) {
      list.hidden = heading.parentElement.hidden = !show;
      expand.ariaExpanded = String(show);
    }
    expand.onclick = () => showList(list.hidden);
    function close() {
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      viewer.hidden = true;
      content.replaceChildren();
      showList(true);
    }
    $(`${name}-close`).onclick = close;

    function preview(row, path, staged) {
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      row.setAttribute("aria-current", "true");
      viewer.hidden = false;
      pathLabel.textContent = pathLabel.title = path;
      row.scrollIntoView({ block: "nearest" });
      if (files) void loadInto(content, "workspace/file", { path }, source);
      else void loadInto(content, "git/diff", { path, staged }, patch);
    }

    function folder(target, path) {
      void loadInto(target, "workspace/tree", { path, depth: 1 }, ({ entries, truncated, limits }) => {
        const items = document.createDocumentFragment();
        if (!entries.length) items.append(el("p", "Empty folder", "wb-note"));
        for (const entry of entries) {
          const row = button("", null, "wb-row");
          row.title = entry.path;
          const directory = entry.type === "directory";
          if (directory) {
            const children = el("div", undefined, "wb-children");
            children.hidden = true;
            row.ariaExpanded = "false";
            row.append(icon("right"));
            row.onclick = () => {
              children.hidden = !children.hidden;
              row.ariaExpanded = String(!children.hidden);
              if (!children.hidden) folder(children, entry.path);
              else children.replaceChildren();
            };
            items.append(row, children);
          } else {
            row.onclick = () => preview(row, entry.path);
            items.append(row);
          }
          row.append(icon(directory ? "folder" : "file"), el("span", entry.name));
          if (entry.symlink) row.append(el("small", "Link"));
          if (!directory) row.append(el("small", bytes(entry.size)));
        }
        if (truncated) items.append(el("p", `Listing limited to ${limits.maxEntries} entries.`, "wb-note"));
        return items;
      });
    }

    function changes({ repository, branch, counts, files, truncated, limits }) {
      if (!repository) return el("p", "This workspace is not a Git repository.", "wb-note");
      heading.textContent = branch?.head || branch?.oid?.slice(0, 8) || "Detached HEAD";
      heading.prepend(icon("fork"));
      heading.title = branch?.upstream ?? "";
      const items = document.createDocumentFragment();
      if (truncated) items.append(el("p", `Partial Git status · up to ${limits.maxFiles} files.`, "wb-note"));
      if (!files.length && !truncated) items.append(el("p", "Working tree clean", "wb-note"));
      for (const [key, label] of [["conflicted", "Conflicts"], ["staged", "Staged"], ["unstaged", "Changes"], ["untracked", "Untracked"]]) {
        if (!counts[key]) continue;
        const group = el("details");
        group.open = true;
        const summary = el("summary", label);
        summary.append(el("small", counts[key]));
        group.append(summary);
        const staged = key === "staged";
        for (const file of files) {
          if (!file[key]) continue;
          const row = button("", () => preview(row, file.path, staged), "wb-row");
          row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
          row.dataset.status = file.conflicted ? "U" : staged ? file.index : file.worktree;
          row.append(icon("file"), el("span", row.title), el("b", row.dataset.status));
          group.append(row);
        }
        items.append(group);
      }
      return items;
    }

    function load() {
      if (list.hasChildNodes()) return;
      heading.textContent = files ? project?.name ?? "Workspace" : "Git changes";
      heading.title = files ? project?.workspace ?? "" : "";
      if (files) folder(list, "");
      else void loadInto(list, "git/status", {}, changes);
    }
    function reset() {
      close();
      list.replaceChildren();
    }
    $(`${name}-refresh`).onclick = () => {
      reset();
      load();
    };
    return { load, reset };
  }

  function source({ language, content, lineCount, size, eol }) {
    const fragment = document.createDocumentFragment();
    const pre = el("pre", undefined, "wb-code");
    pre.tabIndex = 0;
    const code = el("code", content);
    // Keep minified files and very large inputs off the synchronous tokenizer.
    const highlight = language && hljs.getLanguage(language) && size <= 128 * 1024 &&
      content.split("\n").every((line) => line.length < 10000);
    if (highlight) code.innerHTML = hljs.highlight(content, { language, ignoreIllegals: true }).value;
    const gutter = el("span", Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"), "wb-lines");
    gutter.ariaHidden = "true";
    pre.append(gutter, code);
    const meta = [highlight ? language : "Plain text", bytes(size), eol === "none" ? "" : eol.toUpperCase(), "Read only"];
    fragment.append(pre, el("div", meta.filter(Boolean).join(" · "), "wb-meta"));
    return fragment;
  }

  function patch({ patch, staged, additions, deletions, binary, truncated, limits }) {
    const fragment = document.createDocumentFragment();
    const meta = el("div", staged ? "Staged" : "Working tree", "wb-meta");
    if (binary) meta.append(" · Binary file");
    else if (truncated) meta.append(` · Patch truncated at ${bytes(limits.maxBytes)}`);
    else meta.append(el("b", `+${additions}`, "wb-plus"), el("b", `−${deletions}`, "wb-minus"));
    fragment.append(meta);
    if (!patch) {
      if (!truncated && !binary) fragment.append(el("p", "No differences", "wb-note"));
      return fragment;
    }
    const pre = el("pre", undefined, "wb-patch");
    pre.tabIndex = 0;
    const lines = patch.match(/[^\n]*\n|[^\n]+$/g);
    // A patch of single-character lines can otherwise create 250k DOM nodes.
    if (lines.length > 20000) {
      pre.textContent = patch;
      meta.append(" · Plain text");
      fragment.append(pre);
      return fragment;
    }
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith("@@")) inHunk = true;
      const style = !inHunk || line.startsWith("@@") ? "wb-hunk"
        : line.startsWith("+") ? "wb-plus" : line.startsWith("-") ? "wb-minus" : "";
      pre.append(el("span", line, style));
    }
    fragment.append(pre);
    return fragment;
  }

  return {
    setProject(next) {
      const changed = next?.id !== project?.id || next?.workspace !== project?.workspace;
      project = next;
      if (!changed) return;
      for (const view of Object.values(views)) view.reset();
      if (!panel.hidden) activate(active);
    },
    withMenu: browser.withMenu,
  };
}

function installSplitter(panel, handle, layout) {
  let preferred = Number(sessionStorage.getItem("workbench-width")) || 440;
  let offset = 0;
  function resize(value = preferred) {
    const max = innerWidth <= 1024 ? innerWidth : innerWidth - 246 - 430;
    const min = Math.min(336, max);
    const width = Math.round(Math.max(min, Math.min(max, value)));
    panel.style.width = `${width}px`;
    handle.ariaValueMin = String(min);
    handle.ariaValueMax = String(max);
    handle.ariaValueNow = String(width);
    layout();
  }
  function save() {
    preferred = Number(handle.ariaValueNow);
    sessionStorage.setItem("workbench-width", String(preferred));
  }
  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    offset = panel.getBoundingClientRect().left - event.clientX;
    handle.setPointerCapture(event.pointerId);
    panel.classList.add("resizing");
    layout();
  };
  handle.onpointermove = (event) => {
    if (handle.hasPointerCapture(event.pointerId)) resize(innerWidth - event.clientX - offset);
  };
  handle.onlostpointercapture = () => {
    panel.classList.remove("resizing");
    save();
    layout();
  };
  handle.onkeydown = (event) => {
    const width = Number(handle.ariaValueNow);
    const next = { ArrowLeft: width + 24, ArrowRight: width - 24, Home: 0, End: innerWidth }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
    save();
  };
  window.addEventListener("resize", () => resize());
  resize();
}

function mountBrowser($, menus) {
  const bridge = window.penguinDesktop?.browser;
  const viewport = $("browser-viewport");
  const url = $("browser-url");
  const status = $("browser-status");
  const toolbar = $("browser-toolbar");
  if (!bridge) {
    toolbar.hidden = true;
    status.textContent = "The embedded browser is available in the Electron desktop app.";
    return { layout() {}, withMenu: (show) => show() };
  }

  let showing = false;
  let nativeMenu = false;
  let frame = 0;
  let currentUrl = "";
  update({ url: "", title: "", canGoBack: false, canGoForward: false, loading: false });
  function report(message) {
    status.textContent = message;
    status.title = message;
    status.classList.add("wb-error");
  }
  function update(state) {
    if (document.activeElement !== url && (state.url !== currentUrl || state.loading)) url.value = state.url;
    currentUrl = state.url;
    $("browser-back").disabled = !state.canGoBack;
    $("browser-forward").disabled = !state.canGoForward;
    $("browser-reload").disabled = !state.url;
    toolbar.ariaBusy = String(state.loading);
    status.classList.remove("wb-error");
    status.textContent = state.loading ? "Loading…" : state.title || state.url || "Enter an address to start browsing.";
    status.title = status.textContent;
    if (state.error) {
      const label = { blocked: "Blocked", load: "Load failed", crashed: "Page crashed" }[state.error.kind];
      report(`${label} · ${state.error.description}`);
    }
  }

  async function invoke(method, arg) {
    try {
      const result = await (arg === undefined ? bridge[method]() : bridge[method](arg));
      if (result) update(result);
      return true;
    } catch (error) {
      if (method === "show") showing = false;
      report(error.message.split("Error: ").at(-1));
      return false;
    }
  }
  for (const action of ["back", "forward", "reload"]) {
    $(`browser-${action}`).onclick = () => void invoke(action);
  }
  toolbar.onsubmit = (event) => {
    event.preventDefault();
    url.blur();
    void invoke("navigate", url.value.trim());
  };
  url.onfocus = () => url.select();
  url.onkeydown = (event) => {
    if (event.key === "Escape") {
      url.value = currentUrl;
      url.blur();
    }
  };

  function covered() {
    return nativeMenu || document.hidden || $("workbench").hidden || $("panel-browser").hidden ||
      $("workbench").classList.contains("resizing") || $("dialog").open || $("sidebar").classList.contains("open") ||
      menus.some((menu) => menu.open) || document.querySelector("details.session-menu[open], .slash-palette:not([hidden]), #alert:not([hidden])");
  }
  function hide() {
    if (!showing) return;
    showing = false;
    return invoke("hide");
  }
  // Native contents paint above the entire DOM. Hide synchronously on overlay
  // changes, but coalesce geometry reads until the next layout frame.
  function layout() {
    if (covered()) {
      cancelAnimationFrame(frame);
      frame = 0;
      return hide();
    }
    if (frame) return;
    frame = requestAnimationFrame(async () => {
      frame = 0;
      const { x, y, width, height } = viewport.getBoundingClientRect();
      if (covered() || !width || !height) return hide();
      const bounds = { x, y, width, height };
      if (showing) return invoke("setBounds", bounds);
      showing = true;
      if (await invoke("show", bounds) && showing) await invoke("getState");
    });
  }

  const unsubscribe = bridge.onState((state) => {
    update(state);
    // The main process also hides the view on renderer/project changes.
    if (!state.visible && showing) {
      showing = false;
      layout();
    }
  });
  new ResizeObserver(layout).observe(viewport);
  const observer = new MutationObserver(layout);
  for (const node of [...menus, $("dialog"), $("sidebar"), $("slash-palette"), $("mention-palette"), $("alert")]) {
    observer.observe(node, { attributes: true, attributeFilter: ["hidden", "open", "class"] });
  }
  observer.observe($("sessions"), { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
  document.addEventListener("visibilitychange", layout);
  window.addEventListener("pagehide", () => {
    cancelAnimationFrame(frame);
    unsubscribe();
    void hide();
  });
  return {
    layout,
    async withMenu(show) {
      nativeMenu = true;
      try {
        await layout();
        await show();
      } finally {
        nativeMenu = false;
        layout();
      }
    },
  };
}

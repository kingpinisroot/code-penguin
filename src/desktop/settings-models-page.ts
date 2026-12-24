import type { ModelAtelierDeps, ModelData, ModelItem, ModelTarget } from "./settings-models-data.js";
import type { ModelDetailsUi } from "./settings-models-details.js";
import type { ModelListsUi } from "./settings-models-lists.js";

// The page around the model lists: its filters and views, the default model, the open chat, the
// fallback order and the danger zone. `render` draws all of it.

type AtelierView = "cards" | "matrix" | "pricing";
type ModelFilter = "all" | "enabled" | "disabled" | "reasoning" | "tools" | "images" | "unpriced";

const modelFilters: Array<[id: ModelFilter, label: string]> = [["all", "All"], ["enabled", "Enabled"], ["disabled", "Disabled"], ["reasoning", "Reasoning"],
  ["tools", "Tools"], ["images", "Images"], ["unpriced", "No price"]];

export function mountModelPage(deps: ModelAtelierDeps, {
  native, allModels, find, selected, isDefault, locked, anchorOf, explainSelection,
}: ModelData, {
  keyed, keepFocus, guard, capabilityRail, modeChips, reasoningRow, spec, specRows, inspect,
}: ModelDetailsUi, { expanded, providerSection, matrix, prices }: ModelListsUi) {
  const {
    $, el, button, icon, state, ui, save, notice, savedNotice, profiles, formatModelName, effortLabel, providerDialog, statePanel,
    describeDisabled, navigate, chat,
  } = deps;

  // ---- Filters and views --------------------------------------------------------------
  let view: AtelierView = "cards", filter: ModelFilter = "all";
  function matches(item: ModelItem) {
    const words = $<HTMLInputElement>("model-filter-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const terms = (item.name + " " + item.id + " " + item.profile.label).toLowerCase();
    if (!words.every(word => terms.includes(word))) return false;
    switch (filter) {
      case "enabled": return item.enabled;
      case "disabled": return !item.enabled;
      case "reasoning": return item.reasoning.supported === true || item.reasoning.modes.length > 1;
      case "tools": case "images": return item.capabilities[filter] === true;
      case "unpriced": return !item.pricing;
      default: return true;
    }
  }
  function renderTools(items: ModelItem[]) {
    $("atelier-toolbar").hidden = !items.length;
    $("model-filters").replaceChildren(...modelFilters.map(([id, label]) => {
      const chip = keyed(button(label, () => { filter = id; render(); }, "filter-chip"), "filter-" + id);
      chip.setAttribute("aria-pressed", String(filter === id));
      return chip;
    }));
    $("atelier-views").replaceChildren(...([["cards", "Cards"], ["matrix", "Reasoning"], ["pricing", "Pricing"]] as Array<[AtelierView, string]>).map(([id, label]) => {
      const tab = keyed(button(label, () => { view = id; render(); }, "filter-chip"), "view-" + id);
      tab.dataset.atelierView = id;
      tab.setAttribute("aria-pressed", String(view === id));
      return tab;
    }));
  }

  // ---- Default and current chat -------------------------------------------------------
  function renderHero() {
    const host = $("model-hero");
    const item = find(selected().provider, selected().model);
    const chip = el("button", "Global", "scope");
    chip.type = "button";
    chip.dataset.scopeChip = "global";
    chip.title = "Applies to new chats in every project.";
    const eyebrow = el("p", undefined, "hero-eyebrow");
    eyebrow.append("Default model ", chip);
    if (!item) {
      host.replaceChildren(eyebrow, el("h2", "No default model"), el("p", profiles().length ? "Choose a provider and model below."
        : "Add a provider to choose the model new chats start with.", "muted"));
      return;
    }
    const details = keyed(button("Details and pricing…", () => inspect(item)), "hero-details");
    const actions = el("div", undefined, "row-actions");
    actions.append(details);
    const title = el("h2", item.name);
    const row = reasoningRow(item);
    // The card below owns the link target.
    delete row.dataset.settingId;
    for (const control of row.querySelectorAll<HTMLElement>("[data-focus-key]")) control.dataset.focusKey = "hero-" + control.dataset.focusKey;
    host.replaceChildren(eyebrow, title, el("p", item.profile.label + " · " + item.id, "muted"), spec(specRows(item)), capabilityRail(item), row, actions);
  }

  function renderChat() {
    const host = $("model-chat-strip");
    const current = state.boot && chat();
    host.hidden = !current;
    if (!current) return;
    const { title, model, provider, data, mode } = current;
    const item = find(provider, model);
    const copy = el("div");
    const scope = el("span", "This chat", "scope");
    const name = el("strong", item?.name ?? (model ? formatModelName(model) : "No model"));
    const overridden = data && data.effective !== "default";
    const other = item && !isDefault(item);
    copy.append(el("p", title, "hero-eyebrow"), name, scope,
      el("small", [other ? "Uses another model than the global default" : "Uses the global default model",
        !data ? "" : overridden ? "reasoning is set for this chat" : "reasoning follows the model default"].filter(Boolean).join(" · "), "muted"));
    const parts: HTMLElement[] = [copy];
    if (data?.modes.length! > 1 && item) {
      const chips = modeChips(item, data!.modes, mode, current.setReasoning, "Reasoning for this chat");
      for (const control of chips.children as HTMLCollectionOf<HTMLButtonElement>) {
        control.dataset.focusKey = "chat-" + control.dataset.mode;
        delete control.dataset.edit;
        control.dataset.chatEdit = "";
        if (control.dataset.mode === "default") {
          const inherited = data!.modelDefault && data!.modelDefault !== "default" ? effortLabel(data!.modelDefault) : "Auto";
          control.textContent = "Model default · " + inherited;
          control.title = "Use the global setting of this model";
        }
      }
      parts.push(chips);
    } else parts.push(el("p", data?.reasoningSupported === false ? "This model has no reasoning options." : "No reasoning options are known for this model.", "muted"));
    const actions = el("div", undefined, "row-actions");
    const standard = find(selected().provider, selected().model);
    if (other && standard) {
      const reset = keyed(button("Use default model", () => current.setModel(standard.profile.id, standard.id)), "chat-reset");
      reset.dataset.chatEdit = "";
      actions.append(reset);
    }
    actions.append(keyed(button("Open in composer", current.open), "chat-open"));
    host.replaceChildren(...parts, actions);
    syncChat();
  }
  /** Locks or frees the strip's controls in place, because the chat becomes busy and idle without a redraw. */
  function syncChat() {
    const controls = $("model-chat-strip").querySelectorAll<HTMLButtonElement>("[data-chat-edit]");
    if (!controls.length) return;
    const busy = Boolean(chat()?.busy);
    for (const control of controls) {
      control.disabled = busy;
      describeDisabled(control, "Wait for this chat’s response to finish.");
    }
  }

  // ---- Fallback order ------------------------------------------------------------------
  let order: ModelTarget[] = [];
  const savedOrder = () => (selected().fallbacks ?? []).map(({ provider, model }) => ({ provider, model }));
  const fallbackForm = ui.manual("fallback-form", {
    read: () => JSON.stringify(order),
    restore: () => { order = savedOrder(); $("fallback-picker").hidden = true; renderFallbacks(); },
    save: async () => {
      const result = await save({ kind: "providerFallbacks", fallbacks: order });
      savedNotice("Fallback order saved.", result);
    },
  });
  function move(from: number, to: number) {
    if (to < 0 || to >= order.length || from === to) return;
    order.splice(to, 0, ...order.splice(from, 1));
    changedOrder("fallback-" + (to > from ? "down" : "up") + ":" + JSON.stringify(order[to]));
  }
  function changedOrder(focus?: string) {
    renderFallbacks();
    fallbackForm.sync();
    const target = (focus && document.querySelector('[data-focus-key="' + CSS.escape(focus) + '"]')) as HTMLButtonElement | null | undefined;
    (target?.disabled ? target.parentElement!.querySelector<HTMLButtonElement>("button:enabled") : target)?.focus();
  }
  let dragged: number | null = null;
  function renderFallbacks() {
    const list = $("fallback-list");
    list.replaceChildren(...order.map((target, index) => {
      const item = find(target.provider, target.model);
      const id = JSON.stringify(target);
      const row = el("li", undefined, "fallback-row");
      row.draggable = !locked();
      row.ondragstart = event => { dragged = index; event.dataTransfer!.effectAllowed = "move"; row.classList.add("dragging"); };
      row.ondragend = () => { dragged = null; row.classList.remove("dragging"); };
      row.ondragover = event => { if (dragged !== null) event.preventDefault(); };
      row.ondrop = event => { event.preventDefault(); if (dragged !== null) move(dragged, index); };
      const copy = el("div");
      copy.append(el("strong", item?.name ?? formatModelName(target.model)), el("small", item ? item.profile.label : "No longer available"));
      const control = (name: "up" | "down" | "remove", symbol: string, run: () => void, disabled?: boolean) => {
        const node = keyed(button("", run, "icon"), "fallback-" + name + ":" + id);
        node.append(icon(symbol));
        node.ariaLabel = node.title = { up: "Move up", down: "Move down", remove: "Remove" }[name] + " · " + copy.firstElementChild!.textContent;
        node.disabled = disabled || locked();
        return node;
      };
      row.append(el("span", String(index + 1).padStart(2, "0"), "row-index"), copy,
        control("up", "up", () => move(index, index - 1), index === 0), control("down", "down", () => move(index, index + 1), index === order.length - 1),
        control("remove", "close", () => { order.splice(index, 1); changedOrder(); $("edit-fallbacks").focus(); }));
      return row;
    }));
    if (!order.length) list.append(el("li", "No fallbacks. A failed request is reported instead.", "muted"));
    if (!$("fallback-picker").hidden) renderPicker();
  }
  function renderPicker(query = $<HTMLInputElement | null>("fallback-search")?.value ?? "") {
    const host = $("fallback-picker");
    if (!$<HTMLElement | null>("fallback-search")) {
      const label = el("label", "Add a fallback model");
      const input = el("input");
      input.id = "fallback-search";
      input.type = "search";
      input.placeholder = "Search enabled models";
      input.autocomplete = "off";
      input.oninput = () => renderPicker();
      input.onkeydown = event => {
        if (event.key === "Escape") { event.stopPropagation(); host.hidden = true; $("edit-fallbacks").focus(); }
        if (event.key === "Enter") { event.preventDefault(); host.querySelector<HTMLElement>(".fallback-choice")?.click(); }
      };
      label.append(input);
      host.replaceChildren(label, el("div", undefined, "fallback-choices"));
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const used = new Set(order.map(target => JSON.stringify(target)));
    const open = allModels().filter(item => item.enabled && !isDefault(item) && !used.has(JSON.stringify({ provider: item.profile.id, model: item.id })) &&
      words.every(word => (item.name + " " + item.id + " " + item.profile.label).toLowerCase().includes(word)));
    const choices = host.lastElementChild!;
    choices.replaceChildren(...open.slice(0, 30).map(item => {
      const choice = button("", () => {
        order.push({ provider: item.profile.id, model: item.id });
        changedOrder();
        if (order.length >= 10) { host.hidden = true; $("edit-fallbacks").focus(); } else $("fallback-search").focus();
      }, "fallback-choice");
      choice.append(el("strong", item.name), el("small", item.profile.label));
      return choice;
    }));
    if (!open.length) choices.append(el("p", "No other enabled models match.", "muted"));
  }
  $("edit-fallbacks").onclick = () => {
    const host = $("fallback-picker");
    if (order.length >= 10) return notice("The fallback order holds up to 10 models.", "warning");
    host.hidden = !host.hidden;
    if (host.hidden) return;
    renderPicker("");
    $<HTMLInputElement>("fallback-search").value = "";
    $("fallback-search").focus();
  };

  // ---- Page ------------------------------------------------------------------------------
  function renderDanger() {
    const rows = [
      ...profiles().map(profile => ui.danger("Remove " + profile.label, "Deletes this provider, its saved key and its model settings.", "Confirm removal",
        async () => { explainSelection(await save({ kind: "removeProvider", id: profile.id })); return "Removed."; })),
      ui.danger("Clear fallback order", "Failed requests are reported instead of trying another model.", "Confirm clearing",
        async () => { await save({ kind: "providerFallbacks", fallbacks: [] }); return "Fallback order cleared."; }),
    ];
    for (const { start } of rows) guard(start);
    $("models-danger").replaceChildren(...rows.map(({ row }) => row));
  }
  function render() {
    if (!state.boot) return;
    keepFocus(() => {
      const items = allModels();
      const visible = items.filter(matches);
      const searching = Boolean($<HTMLInputElement>("model-filter-search").value.trim());
      renderTools(items);
      renderHero();
      renderChat();
      const container = $("providers");
      container.hidden = view !== "cards" && items.length > 0;
      $("reasoning-matrix").hidden = view !== "matrix" || !items.length;
      $("pricing-table").hidden = view !== "pricing" || !items.length;
      container.replaceChildren(...profiles().filter(profile => !(searching || filter !== "all") || visible.some(item => item.profile === profile))
        .map(profile => providerSection(profile, visible.filter(item => item.profile === profile), searching)));
      $("reasoning-matrix").replaceChildren(...(view === "matrix" ? [matrix(visible)] : []));
      $("pricing-table").replaceChildren(...(view === "pricing" ? [prices(visible)] : []));
      if (!profiles().length) {
        container.append(statePanel("empty", "No providers configured",
          "Add the providers and models you want available in chat.",
          "Add provider…", () => providerDialog(undefined, { testOnSave: true }),
          { disabled: !native(), disabledTitle: "Available in the desktop app." }));
      } else if (!visible.length) {
        // Without any models the tables are hidden, so the message belongs to the list.
        (view === "cards" || !items.length ? container : view === "matrix" ? $("reasoning-matrix") : $("pricing-table")).replaceChildren(
          statePanel("empty", "No matching models", "Try another search or filter.", "Clear filters", () => {
            filter = "all";
            $<HTMLInputElement>("model-filter-search").value = "";
            render();
          }));
      }
      if (!fallbackForm.dirty()) order = savedOrder();
      renderFallbacks();
      if (!ui.locked("fallback-form")) fallbackForm.rebase();
      // Keep an armed confirmation in place while other parts refresh.
      if (!$("models-danger").querySelector(".armed")) renderDanger();
    });
  }
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  $<HTMLInputElement>("model-filter-search").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 120);
  };

  return {
    render, inspect, syncChat,
    renderChat: () => keepFocus(renderChat),
    /** Draw the row a link points to: tables on demand, cards beyond the first page, models behind a filter. */
    reveal(anchor: string) {
      if (!state.boot) return;
      const wanted: AtelierView | null = anchor === "reasoning" ? "matrix" : anchor === "pricing" ? "pricing" : anchor.startsWith("reasoning.") ? "cards" : null;
      if (!wanted) return;
      const item = wanted === "cards" && allModels().find(entry => anchorOf(entry) === anchor);
      if (wanted === "cards" && !item) return;
      if (view === wanted && (!item || document.querySelector('[data-setting-id="models.' + CSS.escape(anchor) + '"]'))) return;
      view = wanted;
      filter = "all";
      $<HTMLInputElement>("model-filter-search").value = "";
      if (item) expanded.add(item.profile.id);
      render();
    },
    entities: () => allModels().map(item => ({ title: item.name, section: "Models · " + item.profile.label, terms: item.id + " reasoning model",
      tags: ["model", "global", ...(item.enabled ? [] : ["disabled"])], run: () => navigate("models", anchorOf(item)) })),
  };
}

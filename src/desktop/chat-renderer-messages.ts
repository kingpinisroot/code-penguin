import { chainEdgeWheel } from "./chat-markdown.js";
import type { MessageActions } from "./chat-renderer-actions.js";
import type {
  ChatContent, ChatRendererDeps, ChatSession, MessageBody, PluginEvent, ReasoningState, ResponseModel, TimelineItem, Turn, VariantItem,
  WritableDataset,
} from "./chat-renderer-types.js";
import type { ConversationTurns } from "./chat-turns.js";
import type { ActivityModel as ConversationActivity } from "./run-cockpit-ui.js";

// The messages of a turn: what the user sent, with its attachments, command and skills, and each
// response with its reasoning, notices and footer. Also the markers of the plugins a turn used.

type MessageBodies = ReadonlyMap<number, MessageBody>;
interface MessageNodeOptions {
  completed?: boolean | "";
  final?: boolean;
  previous?: MessageBodies;
}

/** The streamed placeholder that a committed response replaces. */
interface PendingResponse { node: Element; details?: HTMLElement | null }

export type Messages = ReturnType<typeof mountMessages>;

export function mountMessages(deps: ChatRendererDeps, { markdown, renderChatContent }: ChatContent,
  { actionButton, responseNavigation, turnNotice }: MessageActions) {
  const {
    el, button, icon, state, show, activeRuntime, runtimeInfo, runtimeNames, runtimeLogo, displayResponseIdentity, backgroundDelivery,
    prependPluginIcon, attachmentItem, openActivity, appendReasoning,
  } = deps;

  function assistantHeading(model?: string, runtime = activeRuntime()) {
    const heading = el("header");
    heading.append(runtimeLogo(runtime), el("span", runtime === "penguin" ? "Code Penguin" : runtimeNames[runtime], "author"));
    if (model) heading.append(el("small", model, "response-model"));
    return heading;
  }

  function modelIdentity(item?: Pick<TimelineItem, "responseModel"> | null, fallback?: unknown) {
    const raw = item?.responseModel ?? fallback;
    if (!raw) return "";
    return typeof raw === "string" ? raw : displayResponseIdentity(raw as ResponseModel);
  }

  // ---- Plugins --------------------------------------------------------------
  // A command or a started tool is evidence of use. Mentions, availability and
  // assistant proposals alone are not. Rebuild the same index on timeline replay.
  function pluginOwner({ command, name, args, display }: PluginEvent): string | undefined {
    const plugins = (state.boot?.plugins ?? []).filter(plugin => plugin.kind === "penguin");
    const namespace = (value?: string) => /^([a-z0-9][a-z0-9-]*):[^:]+$/.exec(value!)?.[1];
    if (command) {
      const id = namespace(command.name) ?? namespace(command.skillId);
      if (id) return id;
      return plugins.find(plugin => plugin.commands?.some(alias =>
        alias.name === command.name && alias.skillId === command.skillId))?.id;
    }
    const skill = name === "loadSkill" && args?.id as string | undefined;
    const agent = ["task", "delegate_task"].includes(name!) && args?.agent as string | undefined;
    const server = display?.mcp?.server ?? /^mcp__(.+?)__/.exec(name!)?.[1];
    if (!skill && !agent && !server) return;
    const matches = plugins.filter(plugin =>
      (skill && plugin.skills?.some(item => item.id === skill)) ||
      (agent && plugin.agents?.some(item => item.name === agent)) ||
      (server && plugin.mcpServers?.some(item => item.name === server)));
    if (matches.length === 1) return matches[0].id;
    if (!matches.length) return namespace((skill || agent) as string | undefined);
  }

  function pluginCapability({ command, name, args, display }: PluginEvent) {
    if (command) return "command /" + command.name;
    if (name === "loadSkill") return "skill " + args!.id;
    if (args?.agent) return "agent " + args.agent;
    return display?.mcp ? "tool " + display.mcp.server + " / " + display.mcp.tool : "tool " + name;
  }

  // Finished vendor runs reuse their live rows, which carry no arguments.
  const pluginUses = new WeakMap<Element, PluginEvent>();

  // One marker per plugin and turn, at the first use. Further uses raise its count.
  function includePlugin(turn: Turn, event: PluginEvent, anchor: Element, id = pluginOwner(event)) {
    if (!id) return;
    turn.plugins ??= new Map();
    let use = turn.plugins.get(id);
    if (!use) {
      const plugin = state.boot!.plugins.find(item => item.kind === "penguin" && item.id === id);
      const label = plugin?.displayName || plugin?.name || id;
      const chip = button("", () => {
        show("plugins");
        if (plugin) deps.viewInstalledPlugin(id);
      }, "command-chip plugin-inclusion");
      chip.dataset.pluginId = id;
      chip.dataset.label = label;
      if (!plugin) chip.dataset.missing = "";
      if (plugin?.iconUrl) prependPluginIcon(chip, plugin.iconUrl, "slash-icon");
      else chip.prepend(icon("plugin"));
      if (event.command) chip.append(el("code", "@" + id));
      const count = el("small", undefined, "inclusion-count");
      chip.append(el("span", "Plugin loaded: " + label + (plugin ? "" : " (not installed)"), "chip-label"), count);
      use = { chip, count, inMessage: anchor.classList.contains("user"), capabilities: new Set(), calls: new Set() };
      turn.plugins.set(id, use);
      if (use.inMessage) anchor.prepend(chip);
      else placeInclusion(turn, chip, anchor);
    }
    use.calls.add(event.command ? "command" : event.id ?? event);
    use.capabilities.add(pluginCapability(event));
    use.chip.dataset.capabilities = use.chip.title = [...use.capabilities].join(" · ");
    use.count.textContent = use.calls.size > 1 ? "×" + use.calls.size : "";
  }

  function placeInclusion(turn: Turn, chip: HTMLElement, anchor: Element) {
    let row = turn.pluginList ?? anchor.nextElementSibling;
    if (!row?.classList.contains("plugin-inclusions")) {
      row = el("div", undefined, "plugin-inclusions");
      anchor.after(row);
    }
    row.append(chip);
    const chips = [...turn.plugins!.values()].filter(use => !use.inMessage).map(use => use.chip);
    if (!turn.pluginList && chips.length >= 4) {
      // Four or more would outgrow the answer. Share one line at the first use.
      const list = turn.pluginList = el("details", undefined, "plugin-inclusions");
      list.open = deps.transcriptDetail === "Verbose";
      const summary = el("summary");
      summary.append(icon("plugin"), el("span"), icon("right"));
      list.append(summary);
      const rows = new Set(chips.map(item => item.parentElement!));
      rows.values().next().value!.before(list);
      list.append(...chips);
      for (const old of rows) old.remove();
    }
    if (turn.pluginList) turn.pluginList.querySelector("summary span")!.textContent = chips.length + " plugins loaded";
  }

  // ---- User messages --------------------------------------------------------
  // Attached skills travel as text behind the message. See the send path in runChat.
  function splitAttachedSkills(content?: string) {
    const [text, ...parts] = (content ?? "").split(/\n\n\[Skill: ([a-z0-9][a-z0-9:-]*)\]\n/);
    return { text, skills: parts.flatMap((id, index) => index % 2 ? [] : [{ id, instructions: parts[index + 1] }]) };
  }

  function appendUser(turns: ConversationTurns, item: TimelineItem, session: ChatSession | null | undefined, activity: ConversationActivity,
    previous?: MessageBodies) {
    if (item.background) {
      const { label, results } = backgroundDelivery(item.background, activity.agents);
      const details = el("details", undefined, "helper-delivery");
      details.dataset.collapseKey = JSON.stringify(item.background.taskIds);
      details.append(el("summary", label));
      for (const { name, status, text } of results) {
        const row = el("div");
        row.append(el("strong", name), " · " + status);
        if (text) row.append(el("p", text));
        details.append(row);
      }
      turns.user(item, details);
      return label;
    }
    const node = messageNode(item, session, { previous });
    turns.user(item, node);
    if (!node) return;
    const turn = turns.resolve();
    if (item.command) {
      const owner = pluginOwner(item);
      if (owner) includePlugin(turn, item, node, owner);
      else node.prepend(commandChip(item.command));
    }
    for (const { id } of splitAttachedSkills(item.content).skills) {
      includePlugin(turn, { id: "attached " + id, name: "loadSkill", args: { id } }, node);
    }
  }

  function commandChip(command: { name: string }) {
    const chip = el("span", undefined, "command-chip");
    const name = typeof command.name === "string" ? command.name : "";
    if (name) chip.append(el("code", `/${name}`));
    const known = state.commands.find(({ name: candidate }) => candidate === name);
    if (known?.label) chip.append(el("span", known.label, "chip-label"));
    return chip;
  }

  // ---- Reasoning ------------------------------------------------------------
  function reasoningBlock(text: string, { interrupted = false, streaming = false }: { interrupted?: boolean; streaming?: boolean } = {}) {
    const details = el("details", undefined, "reasoning");
    details.open = deps.transcriptDetail !== "Normal";
    details.dataset.state = interrupted ? "interrupted" : streaming ? "streaming" : "completed";
    const summary = el("summary");
    summary.append(icon("reason"), el("span", interrupted ? "Reasoning (interrupted)" : "Reasoning"), icon("right"));
    const body = markdown(text);
    body.classList.add("reasoning-body");
    if (interrupted) body.classList.add("reasoning-partial");
    chainEdgeWheel(body);
    // The body stays last: its scroll position is saved and restored.
    details.append(summary, ...storageNote(text), body);
    return details;
  }

  // Asking a closed block for its scroll position lays out its hidden text, each time again.
  // With many blocks that froze the window at the end of every turn, so only shown blocks are asked.
  function reasoningState(details?: HTMLDetailsElement | null): ReasoningState | null | undefined {
    if (!details) return details;
    const group = details.closest<HTMLDetailsElement>(".tool-group");
    return {
      open: details.open, visible: details.open && group?.open,
      top: details.open && group?.open !== false ? details.lastElementChild!.scrollTop : 0,
      focused: details.firstElementChild === document.activeElement,
    };
  }

  function openReasoning(details?: HTMLDetailsElement | null, state?: ReasoningState | null) {
    if (!details || !state) return;
    if (details.open !== state.open) details.open = state.open;
    const group = details.closest<HTMLDetailsElement>(".tool-group");
    if (state.visible && group && !group.open) group.open = true;
  }

  function restoreReasoning(details?: HTMLDetailsElement | null, state?: ReasoningState | null) {
    if (!details || !state) return;
    openReasoning(details, state);
    if (state.top) details.lastElementChild!.scrollTop = state.top;
    if (state.focused) (details.firstElementChild as HTMLElement).focus({ preventScroll: true });
  }

  // Reasoning joins the activity above its response, so steps that only think and
  // call tools share one disclosure. Returns that activity, if the response has reasoning.
  function placeResponse(block: HTMLElement, node: HTMLElement | null, pending?: PendingResponse) {
    const details = node?.querySelector<HTMLDetailsElement>(":scope > .reasoning");
    let group: HTMLDetailsElement | null | undefined;
    if (details) {
      if (node!.dataset.reasoningKey) details.dataset.responseKey = node!.dataset.reasoningKey;
      if (pending?.details?.isConnected) {
        pending.details.replaceWith(details);
        group = details.closest<HTMLDetailsElement>(".tool-group");
      } else appendReasoning(group = openActivity(block, el, icon, pending?.node), details);
    } else pending?.details?.remove();
    const visible = node?.childElementCount;
    if (pending) {
      if (visible) pending.node.replaceWith(node!);
      else pending.node.remove();
    } else if (visible) block.append(node!);
    return group;
  }

  // ---- Message nodes --------------------------------------------------------
  // sessions/store.ts shortens long text and ends it with a marker.
  const shortened = (text: unknown) => typeof text === "string" &&
    /\[(?:response|reasoning|tool output) truncated to fit the session event limit\]$/.test(text);

  /** A quiet line next to shortened reasoning or tool output. The answer itself is complete, so the chat shows no warning. */
  function storageNote(text: unknown) {
    return shortened(text) ? [el("small", "Shortened in the saved chat · up to 64 KB per step", "storage-note")] : [];
  }

  // Cache only the rendered message body. Surrounding controls, permissions,
  // attachment links and activity groups are derived from the latest session.
  const messageBodies = new WeakMap<Element, MessageBody>();
  // `final` marks the answer that ends a run. Only that one gets a footer: text
  // followed by tool calls, and text of a run that still works, stays plain.
  function messageNode(item: TimelineItem, session = state.session, { completed = false, final = false, previous }: MessageNodeOptions = {}) {
    const isAssistant = item.role === "assistant";
    // Some models send only line breaks before a tool call.
    const hasBody = Boolean(isAssistant ? item.content?.trim() : item.content);
    if (!hasBody && !isAssistant && !item.command && !item.attachments?.length) return null;
    // Penguin's own loop ends a run on such a reply. Other agents may finish with activity only.
    const unanswered = isAssistant && !hasBody && !item.toolCalls?.length && !item.runtimeInterrupted &&
      (item.runtime ?? activeRuntime()) === "penguin";
    if (isAssistant && !hasBody && !item.reasoning && !item.variants && !unanswered) return null;
    const isHandoff = session?.branchType === "fork" && item.eventIndex === 0 && item.role === "user"
      && item.content?.startsWith("Conversation hand-off from ");
    const item0 = el("article", undefined, isAssistant ? "assistant-response" : isHandoff ? "message handoff" : "message user");
    if (isHandoff) {
      const details = el("details");
      details.append(el("summary", "Conversation hand-off"), markdown(item.content!));
      item0.append(details);
    } else {
      if (item.guidance?.id) {
        item0.dataset.guidanceId = item.guidance.id;
        item0.append(el("small", "Guidance delivered", "guidance-delivered"));
      }
      if (session?.events?.[item.eventIndex]?.injected) item0.append(el("small", "Manually added", "muted"));
      if (item.attachments?.length) {
        const list = el("ul", undefined, "attachment-list");
        list.setAttribute("aria-label", "Message attachments");
        list.append(...item.attachments.map((file) => attachmentItem(file, { session: item.sessionId ?? session?.id })));
        item0.append(list);
      }
      if (isAssistant && item.reasoning) item0.append(reasoningBlock(item.reasoning, { interrupted: item.runtimeInterrupted }));
      if (hasBody) {
        const { text, skills } = isAssistant ? { text: item.content!, skills: [] } : splitAttachedSkills(item.content);
        const key = Number.isInteger(item.eventIndex)
          ? [session?.id, item.eventIndex, item.role, item.variants?.selected ?? 1].join(":") : null;
        const cached = previous?.get(item.eventIndex);
        if (key && cached?.key === key && cached.text === text) {
          item0.append(...cached.nodes);
          messageBodies.set(item0, cached);
        } else {
          const first = item0.childElementCount;
          renderChatContent(item0, text, isAssistant, false, key);
          if (key) messageBodies.set(item0, { key, text, nodes: [...item0.children].slice(first) });
        }
        for (const skill of skills) {
          const details = el("details", undefined, "attached-skill");
          const summary = el("summary");
          summary.append(icon("skills"), el("span", "Skill attached · " + skill.id));
          details.append(summary, el("pre", skill.instructions, "skill-instructions"));
          item0.append(details);
        }
      }
    }
    if (unanswered) item0.append(turnNotice("empty", "The model sent no answer and no tool call. Try again or choose another model."));
    if (isAssistant && item.runtimeInterrupted) item0.append(turnNotice("interrupted", "Interrupted response · Partial output"));
    if (isAssistant && shortened(item.content)) {
      item0.append(turnNotice("truncated", "The saved answer is shortened. A chat keeps up to 64 KB per step."));
    }
    if (Number.isInteger(item.eventIndex)) {
      (item0.dataset as WritableDataset).eventIndex = item.eventIndex;
      item0.dataset.reasoningKey = `${item.id ?? item.eventIndex}:${item.variants?.selected ?? 1}`;
      item0.tabIndex = -1;
      const actions = el("footer", undefined, "message-actions");
      const sessionId = session?.id;
      const cards = [...item0.querySelectorAll(":scope > .markdown-card")];
      for (const action of item.actions ?? []) {
        if (action === "regenerate" || action === "fork") continue;
        if (action === "copy" && (isAssistant || item0.querySelector(":scope > .standalone-code"))) continue;
        actions.append(actionButton(action, sessionId, item));
      }
      if ((item.variants?.count as number) > 1) actions.append(responseNavigation(sessionId, item as VariantItem));
      if (hasBody) {
        actions.append(actionButton("quote", sessionId, item));
        // Panel controls copy a fragment. The footer always copies the original response.
        if (isAssistant) actions.append(actionButton("copy", sessionId, item));
      }
      if (item.role === "user" && item.actions?.includes("edit")) actions.append(actionButton("revert", sessionId, item));
      if (!item.toolCalls?.length) {
        for (const action of ["regenerate", "fork"] as const) {
          if (!item.actions?.includes(action) || (action === "regenerate" && !runtimeInfo()!.features.regenerate)) continue;
          const control = actionButton(action, sessionId, item);
          if (completed) {
            actions.classList.add("run-actions");
            control.dataset.runAction = action;
          }
          actions.append(control);
        }
      }
      if (isAssistant && cards.length && item.id && sessionId && !item.runtimeInterrupted) {
        actions.append(deps.workbench.docs.saveMenu(sessionId, item.id));
      }
      if (actions.children.length && (!isAssistant || final)) item0.append(actions);
    }
    return item0;
  }

  return {
    assistantHeading, modelIdentity, pluginUses, includePlugin, appendUser, reasoningBlock, reasoningState, openReasoning, restoreReasoning,
    placeResponse, storageNote, messageBodies, messageNode,
  };
}

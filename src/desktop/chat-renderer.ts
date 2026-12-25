// The chat transcript: messages, tool rows, response variants and the follow-up queue.
import { mountFollowUpQueue, mountMessageActions } from "./chat-renderer-actions.js";
import { mountConversationRenderer } from "./chat-renderer-conversation.js";
import { mountMessages } from "./chat-renderer-messages.js";
import { mountToolRows } from "./chat-renderer-tools.js";
import type { MessageActions } from "./chat-renderer-actions.js";
import type { ChatRendererDeps } from "./chat-renderer-types.js";

export type { ChatRendererDeps } from "./chat-renderer-types.js";

/**
 * Renders the open chat. Each part receives the parts below it and imports only their types. The
 * message actions reach the timeline above them through the functions passed in here.
 */
export function mountChatRenderer(deps: ChatRendererDeps) {
  const {
    $, el, button, icon, state, hljs, notice, modal, activeProject, activePermissionPreset, composerKey, safeFenceFor, syncDraft,
    focusComposer, openCodeComposer, insertCodeBlock, createChatMarkdown,
  } = deps;

  const actions: MessageActions = mountMessageActions(deps, anchorIndex => conversation.renderMessages(anchorIndex),
    eventIndex => conversation.drawThrough(eventIndex));
  const { copyButton, copyIcon, responseNode, recoveryNotice } = actions;
  const content = createChatMarkdown({
    $, el, button, icon, copyIcon, state, hljs, notice, modal, activeProject, activePermissionPreset,
    composerKey, safeFenceFor, syncDraft, focusComposer, openCodeComposer, insertCodeBlock,
    get workbench() { return deps.workbench; },
    get codeComposer() { return deps.codeComposer; },
  });
  const { rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel } = content;
  const messages = mountMessages(deps, content, actions);
  const {
    modelIdentity, pluginUses, includePlugin, appendUser, reasoningBlock, reasoningState, restoreReasoning, placeResponse,
    messageNode,
  } = messages;
  const tools = mountToolRows(deps, content, messages);
  const { activity, activityStatus, toolActivity, finishTool, activityKey, runtimeActivity, appendSavedActivities } = tools;
  const conversation = mountConversationRenderer(deps, content, actions, messages, tools);
  const {
    followingChat, turnRail, setEmpty, syncJump, transcript, timelineFallback, chatView, announceResponse, runNotice,
    newConversationView, restoreTerminalState, showOutcome, mountConversation, runtimeDivider, renderMessages, drawEarlier,
  } = conversation;
  const { queuedFor, refreshQueueRail } = mountFollowUpQueue(deps);

  return {
    copyButton, rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel,
    activity, activityStatus, toolActivity, finishTool, modelIdentity, pluginUses, includePlugin,
    appendUser, reasoningBlock, responseNode, followingChat, turnRail, setEmpty, syncJump,
    reasoningState, restoreReasoning, placeResponse, recoveryNotice, activityKey,
    runtimeActivity, appendSavedActivities, messageNode, transcript, timelineFallback, chatView,
    queuedFor, refreshQueueRail, announceResponse, runNotice, newConversationView, restoreTerminalState,
    showOutcome, mountConversation, runtimeDivider, renderMessages, drawEarlier,
  };
}

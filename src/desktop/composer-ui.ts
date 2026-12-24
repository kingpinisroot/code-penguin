// The composer: the prompt with its context chips, attachments, code blocks, drafts and history.
import { mountDrafts } from "./composer-ui-drafts.js";
import { mountInsertions, safeFenceFor } from "./composer-ui-insert.js";
import { attachedSkills, contextFiles, mountPrompt } from "./composer-ui-prompt.js";
import type { CodeComposerState, ComposerDeps, DraftActions } from "./composer-ui-types.js";

export type { ComposerDeps } from "./composer-ui-types.js";

/**
 * Each part receives the parts below it and imports only from those. The prompt and the insertions
 * reach the drafts above them through the functions passed in here.
 */
export function mountComposer(deps: ComposerDeps) {
  const codeComposer: CodeComposerState = { open: false, replaceStart: null, replaceEnd: null, dismissedAt: null, fromBackticks: false };
  const actions: DraftActions = {
    clearRecall: () => drafts.clearRecall(),
    discardUnusedPastes: () => drafts.discardUnusedPastes(),
  };
  const prompt = mountPrompt(deps, codeComposer, actions);
  const insertions = mountInsertions(deps, codeComposer, prompt, actions);
  const drafts = mountDrafts(deps, codeComposer, prompt, insertions);
  const {
    composerKey, inlinePrompt, pendingContext, pendingAttachments, promptEditor, snapshotPrompt, unsentPastes, setContext, restorePrompt,
    focusComposer, syncPromptContext, replaceRange, insertDictation, addMention, showBlobImage, attachmentItem,
  } = prompt;
  const { resetCodeComposer, openCodeComposer, closeCodeComposer, insertCodeBlock } = insertions;
  const {
    discardUnusedPastes, clearChatDrafts, submitDraft, promptStashes, restoreSavedDrafts, scheduleDraftSave, clearRecall, stashPrompt,
    recallPrompt, openPromptHistory,
  } = drafts;

  return {
    composerKey, inlinePrompt, pendingContext, contextFiles, pendingAttachments, attachedSkills,
    promptEditor, snapshotPrompt, unsentPastes, discardUnusedPastes, clearChatDrafts, setContext,
    restorePrompt, focusComposer, syncPromptContext, replaceRange, insertDictation, addMention,
    showBlobImage, attachmentItem, codeComposer, resetCodeComposer, openCodeComposer,
    closeCodeComposer, safeFenceFor, insertCodeBlock, submitDraft, promptStashes,
    restoreSavedDrafts, scheduleDraftSave, clearRecall, stashPrompt, recallPrompt,
    openPromptHistory,
  };
}

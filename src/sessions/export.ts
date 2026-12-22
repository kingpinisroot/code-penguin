import { selectedSessionEvents } from "./variants.js";
import { redactSecretsInString, redactUnknown } from "./redaction.js";
import { runtimeLink } from "./usage.js";
import type { Session, SessionEvent, SessionMessage } from "./index.js";

export const REASONING_OMITTED_MARKER = "[reasoning omitted: session size limit]";

/** Only the bounded handoff and this segment belong to the target model's context. */
export function runtimeMessages(events: SessionEvent[], end = events.length): SessionMessage[] {
  const start = runtimeLink(events)?.startEventIndex ?? 0;
  const messages = messagesFromEvents(events, end, start);
  if (events[start]?.runtimeHandoff && messages[0]?.role === "system") messages[0].role = "user";
  return messages;
}

export function messagesFromEvents(events: SessionEvent[], end = events.length, start = 0): SessionMessage[] {
  return selectedMessages(selectedSessionEvents(events, end), start);
}

export function selectedMessages(selected: ReturnType<typeof selectedSessionEvents>, start = 0): SessionMessage[] {
  const messages: SessionMessage[] = [];
  for (const { event: ev, eventIndex } of selected) {
    if (eventIndex < start) continue;
    if (ev.type === "meta" || !ev.role) continue;
    const msg: SessionMessage = { role: ev.role, content: ev.content ?? "" };
    if (ev.type === "user" && ev.attachments?.length) msg.attachments = ev.attachments;
    if (ev.type === "assistant" && ev.tool_calls) {
      msg.tool_calls = ev.tool_calls;
    }
    // The omission marker is a transcript note, not model reasoning: it is never replayed.
    if (ev.type === "assistant" && typeof ev.reasoning === "string" && ev.reasoning && ev.reasoning !== REASONING_OMITTED_MARKER) {
      msg.reasoning = ev.reasoning;
    }
    if (ev.type === "tool" && ev.tool_call_id) {
      msg.tool_call_id = ev.tool_call_id;
    }
    messages.push(msg);
  }
  return messages;
}

export function exportSessionMarkdown(session: Session, options: { runInProgress?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`# Session ${session.id}`);
  lines.push("");
  if (options.runInProgress) lines.push("- **Status:** Exported during a run; the last turn may be incomplete.");
  lines.push(`- **Created:** ${session.createdAt}`);
  lines.push(`- **Updated:** ${session.updatedAt}`);
  lines.push(`- **Workspace:** ${session.workspace}`);
  lines.push(`- **Model:** ${session.model}`);
  if (session.title) lines.push(`- **Title:** ${session.title}`);
  for (const attachment of session.attachments) {
    lines.push(`- **Attachment:** ${attachment.name} (${attachment.kind})`);
  }
  lines.push(`- **Messages:** ${session.usage.messageCount}`);
  lines.push(`- **Tool calls:** ${session.usage.toolCallCount}`);
  lines.push("");

  for (const { event: ev } of selectedSessionEvents(session.events.filter((event) => !(event.type === "meta" && event.id === session.id)))) {
    if (ev.type === "meta") continue;
    const time = ev.timestamp ? ` (${ev.timestamp})` : "";
    const role = ev.runtimeHandoff ? "Runtime handoff" : ev.role ?? ev.type;
    lines.push(`## ${role}${time}`);
    lines.push("");
    if (ev.type === "user" && ev.attachments?.length) {
      for (const file of ev.attachments) lines.push(`- **Attachment:** ${file.name} (${file.kind})`);
      lines.push("");
    }
    if (ev.type === "assistant" && ev.tool_calls && ev.tool_calls.length) {
      for (const tc of ev.tool_calls) {
        lines.push(`- Tool: ${tc.name}`);
        lines.push(
          `  \`\`\`json\n${JSON.stringify(redactUnknown(tc.args), null, 2)}\n\`\`\``,
        );
      }
      if (ev.content) {
        lines.push(redactSecretsInString(ev.content));
      }
    } else if (ev.content !== undefined) {
      lines.push(redactSecretsInString(ev.content));
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function sessionToMessages(session: Session): SessionMessage[] {
  return [...session.messages];
}


export interface ChatLink {
  /** The address as typed. */
  raw: string;
  href: string;
  label: string;
  /** Brand icon name, for known sites. */
  logo: string | undefined;
  path: string;
  index: number;
}

type IconFactory = (name: string) => Node;
type Site = [label: string, logo?: string];

const sites = new Map<string, Site>([
  ["github.com", ["GitHub", "github"]],
  ["gitlab.com", ["GitLab", "gitlab"]],
  ["npmjs.com", ["npm", "npm"]],
  ["stackoverflow.com", ["Stack Overflow", "stackoverflow"]],
  ["developer.mozilla.org", ["MDN", "mdnwebdocs"]],
  ["youtube.com", ["YouTube", "youtube"]],
  ["youtu.be", ["YouTube", "youtube"]],
  ["wikipedia.org", ["Wikipedia", "wikipedia"]],
  ["google.com", ["Google", "google"]],
  ["openai.com", ["OpenAI", "openai"]],
  ["anthropic.com", ["Anthropic", "anthropic"]],
]);

// Accept common public suffixes in bare addresses, keeping source files and
// dotted identifiers out of the preview. Explicit URLs need no suffix list.
const suffix = /\.(?:com|org|net|edu|gov|mil|int|info|biz|name|museum|coop|online|site|website|cloud|tech|xyz|shop|store|blog|dev|app|tools|live|news|design|space|social|world|agency|systems|digital|test|example|[a-z]{2})$/i;
const fileSuffix = /\.(?:js|ts|md|py|go|rs|sh|cs|rb|cc|pl|kt|db|gz|so)$/i;
const address = /(?<![\w@./:+-])(?:https?:\/\/[^\s<>"`]+|(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}(?![\w@-]|\.\w)(?::\d+)?(?:[/?#][^\s<>"`]*)?)/gi;

export function* chatLinks(text: string): Generator<ChatLink, void, undefined> {
  for (const match of text.matchAll(address)) {
    let raw = match[0].replace(/[.,!?;:'’”]+$/u, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      let excess = raw.split(close).length - raw.split(open).length;
      while (excess-- > 0 && raw.endsWith(close)) raw = raw.slice(0, -1);
    }
    const explicit = /^https?:\/\//i.test(raw);
    const href = explicit ? raw : "https://" + raw;
    if (!URL.canParse(href)) continue;
    const { hostname, host, username, password } = new URL(href);
    if (username || password || (!explicit && (!suffix.test(hostname) || fileSuffix.test(hostname)))) continue;
    const domain = hostname.replace(/^www\./, "").replace(/^[a-z]{2,3}\.(?=wikipedia\.org$)/, "");
    const [label, logo]: Site = sites.get(domain) ?? [host];
    const path = raw.replace(/^(?:https?:\/\/)?[^/?#]+/i, "");
    yield { raw, href, label, logo, path, index: match.index };
  }
}

function chip(link: ChatLink, icon: IconFactory): HTMLAnchorElement {
  const node = document.createElement("a");
  node.className = "chat-link";
  node.href = node.title = link.href;
  node.setAttribute("aria-label", link.href);
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  const path = document.createElement("span");
  path.textContent = link.path;
  node.append(icon(link.logo ? "brand-" + link.logo : "globe"), link.label, path);
  return node;
}

export function linkify<T extends Node>(body: T, icon: IconFactory): T {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const changes: [target: ChildNode, parts: (Node | string)[], tail: string][] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement!.closest("code, pre, button, .code-block")) continue;
    const anchor = node.parentElement!.closest("a");
    const parts: (Node | string)[] = [];
    let offset = 0;
    for (const link of chatLinks(node.data)) {
      // Preserve authored Markdown labels and destinations.
      if (anchor && (anchor.textContent !== link.raw || anchor.href !== new URL(link.href).href)) continue;
      parts.push(node.data.slice(offset, link.index), chip(link, icon));
      offset = link.index + link.raw.length;
    }
    if (offset) changes.push([anchor ?? node, parts, node.data.slice(offset)]);
  }
  for (const [node, parts, tail] of changes) node.replaceWith(...parts, tail);
  return body;
}

export function draftPreview(row: Element, icon: IconFactory): (text: string) => void {
  let previous: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  return text => {
    if (previous === text) return;
    previous = text;
    clearTimeout(timer);
    row.replaceChildren();
    if (!text.includes(".")) return;
    timer = setTimeout(() => {
      // Also suppress the unfinished fence currently being typed.
      const prose = text
        .replace(/^ {0,3}(`{3,}|~{3,})[^]*?(?:^ {0,3}\1[ \t]*$|(?![^]))/gm, " ")
        .replace(/(`+)[^]*?\1/g, " ");
      const links = new Map<string, ChatLink>();
      for (const link of chatLinks(prose)) links.set(link.href, link);
      row.replaceChildren(...Array.from(links.values(), link => chip(link, icon)));
    }, 120);
  };
}

// PENGUIN: tells the user which files the sandbox hides because of their hard links and what helps in each case.
import path from "node:path";

/** Which program installs files as hard links to a store, as far as the folder tells. Only for the advice. */
export type LinkInstaller = "node" | "python";

export type LinkWarning =
  /** Objects of the repository the command works in, or its whole object store. `checkout` is relative to the project. */
  | { kind: "git-history-warning"; checkout: string; wholeStore: boolean }
  /** Project files hidden because of a name that was not found in the project. `example` is relative to it. */
  | { kind: "project-links-warning"; files: number; example: string; installer?: LinkInstaller }
  /** The same in the Git folder a linked worktree belongs to, apart from Git objects. */
  | { kind: "repository-links-warning"; files: number; folder: string }
  /** Other names of protected files in read roots and runtime packages; possible ones if a protected folder is `unsearched`. */
  | { kind: "approved-links-warning"; files: number; folders: string[]; unsearched?: string };

const VISIBLE_WORKSPACE = "/workspace";

const INSTALLERS: Record<LinkInstaller, string> = {
  node: "pnpm and Bun install packages this way. Delete node_modules outside the sandbox and install again as copies: " +
    "pnpm install --package-import-method=copy, or bun install --backend=copyfile.",
  python: "uv installs packages this way. Delete the virtual environment outside the sandbox and create it again as copies: uv sync --link-mode=copy.",
};

export function linkInstaller(relative: string): LinkInstaller | undefined {
  const parts = relative.split("/");
  return parts.includes("node_modules") ? "node" : parts.includes("site-packages") ? "python" : undefined;
}

export function linkWarningText(event: LinkWarning): string {
  if (event.kind === "git-history-warning") {
    return `Sandbox: Git history in ${JSON.stringify(path.join(VISIBLE_WORKSPACE, event.checkout))} may be unavailable because hard-linked Git objects are hidden. ` +
      "Run git clone --no-hardlinks <source> <new-directory> outside the sandbox and open the new clone.";
  }
  const one = event.files === 1;
  const files = one ? "1 file" : `${event.files} files`, are = one ? "is" : "are", they = one ? "it" : "they", them = one ? "it" : "them";
  const outside = `${are} hidden because ${they} ${one ? "has" : "have"} hard links outside it or in a protected folder`;
  const replace = `Replace ${them} with ${one ? "a copy" : "copies"} outside the sandbox.`;
  switch (event.kind) {
    case "project-links-warning":
      return `Sandbox: ${files} in the project ${outside}, for example ${JSON.stringify(path.join(VISIBLE_WORKSPACE, event.example))}. ` +
        (event.installer ? INSTALLERS[event.installer] : replace);
    case "repository-links-warning":
      return `Sandbox: ${files} in the Git folder ${JSON.stringify(event.folder)} ${outside}. ${replace}`;
    case "approved-links-warning": {
      const hidden = `Sandbox: ${files} below ${event.folders.map((folder) => JSON.stringify(folder)).join(", ")} ${are} hidden because `;
      if (event.unsearched !== undefined) {
        return `${hidden}the protected folder ${JSON.stringify(event.unsearched)} could not be looked through and may hold other names of ${them}. ` +
          "Make that folder readable for your account, or leave it out of the approved folders.";
      }
      return `${hidden}${they} ${one ? "is another name (hard link) of a protected file" : "are other names (hard links) of protected files"}. ` +
        `If commands may read ${them}, replace ${them} with ${one ? "a copy" : "copies"}.`;
    }
  }
}

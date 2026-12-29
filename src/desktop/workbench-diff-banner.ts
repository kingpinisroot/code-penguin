// AI review findings shown inside the diff they are about: a banner before the hunk, and a bar that
// counts the findings the patch does not show. All finding text is model output and is set as text.
import { anchorFindings, type FindingAnchor } from "./review-anchors.js";
import type { AIReview } from "./workbench-ai-review.js";
import type { WorkbenchDeps } from "./workbench-ui-types.js";

interface DiffBannerDeps extends Pick<WorkbenchDeps, "el" | "button" | "icon" | "notice"> {
  ai: Pick<AIReview, "findingsFor" | "applyFix" | "busy">;
  /** The viewer's bar for findings without a place in the patch. */
  bar: HTMLElement;
  /** Opens the list of the review. */
  openReview(): void;
}

/** The diff on screen. */
export interface ShownDiff {
  path: string;
  staged: boolean;
  patch: string | null;
  /** A finding's lines are highlighted and must stay in view. */
  marked: boolean;
}

export interface DiffBanners {
  /** Call after the patch is in `content`. Replaces the banners of an earlier call. */
  show(content: HTMLElement, diff: ShownDiff): Promise<void>;
  /** Removes the bar and drops a pending call. */
  clear(): void;
}

export function diffBanners({ el, button, icon, notice, ai, bar, openReview }: DiffBannerDeps): DiffBanners {
  let generation = 0;

  function clear() {
    generation++;
    bar.hidden = true;
    bar.replaceChildren();
  }

  function banner(reviewId: string, { finding, hunkIndex }: FindingAnchor) {
    const node = el("div", undefined, "ai-banner");
    node.setAttribute("role", "note");
    node.dataset.severity = finding.severity;
    node.dataset.findingId = finding.id;
    node.dataset.hunk = String(hunkIndex);
    const text = el("div", undefined, "ai-banner-text");
    text.append(el("strong", finding.title, "ai-banner-title"), el("p", finding.scenario, "ai-banner-body"));
    const fix = button("Apply fix", async () => {
      fix.disabled = true;
      try {
        // Puts a draft into the composer after the server confirmed the finding. Nothing is sent or written.
        if (await ai.applyFix(reviewId, finding.id) === "outdated") {
          notice("This finding is outdated. Run a new review.");
          node.remove();
        }
      } catch (error) {
        notice((error as Error).message);
      } finally {
        fix.disabled = ai.busy();
      }
    }, "primary ai-banner-fix");
    fix.disabled = ai.busy();
    node.append(icon("review"), text, fix);
    return node;
  }

  async function show(content: HTMLElement, { path, staged, patch, marked }: ShownDiff) {
    clear();
    for (const old of content.querySelectorAll(".ai-banner")) old.remove();
    const pre = content.querySelector("pre.wb-patch");
    if (!pre || !patch) return;
    const run = generation;
    // The diff is on screen first. The review listing then says whether its findings still apply to it.
    const review = await ai.findingsFor(path, staged).catch(() => undefined);
    if (run !== generation || !pre.isConnected || !review?.findings.length) return;
    // A very large patch has no row per line, so nothing can be placed in it.
    const { anchored, unanchored } = pre.querySelector(":scope > .wb-hunk")
      ? anchorFindings(patch, staged ? "staged" : "unstaged", review.findings)
      : { anchored: new Map<number, FindingAnchor[]>(), unanchored: [...review.findings] };
    // Rows are the children of the patch only until the first banner goes in, so look all of them up first.
    const places = [...anchored.values()].flat().map(anchor => ({ anchor, row: pre.children[anchor.headerRow] }));
    let placed = 0;
    for (const { anchor, row } of places) {
      if (!row?.classList.contains("wb-hunk")) {
        unanchored.push(anchor.finding);
        continue;
      }
      row.before(banner(review.reviewId, anchor));
      placed++;
    }
    // The banners pushed the highlighted lines down.
    if (placed && marked) pre.querySelector(".wb-target")?.scrollIntoView({ block: "center" });
    if (!unanchored.length) return;
    const count = unanchored.length;
    bar.replaceChildren(el("small", count === 1 ? "1 finding is not shown inline" : count + " findings are not shown inline"),
      button("View review", openReview, "wb-action"));
    bar.hidden = false;
  }

  return { show, clear };
}

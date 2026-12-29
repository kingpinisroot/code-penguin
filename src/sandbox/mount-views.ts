// PENGUIN: where the sandbox shows a host path. A read root can contain the project, a runtime package can be mounted
// under several names, and a later mount can cover an earlier one: a mask is needed at every place that really shows it.
import path from "node:path";
import { isInside } from "../util/pathContainment.js";

export class MountViews {
  /** In mount order. Without a source the mount is an empty folder. */
  private readonly mounts: Array<{ destination: string; source?: string }> = [];
  private readonly bySource = new Map<string, number[]>();
  private readonly byDestination = new Map<string, number>();

  add(destination: string, source?: string): void {
    const index = this.mounts.push({ destination, source }) - 1;
    this.byDestination.set(destination, index);
    if (source === undefined) return;
    const same = this.bySource.get(source);
    if (same) same.push(index);
    else this.bySource.set(source, [index]);
  }

  /** The mount a path in the sandbox leads to: the last one at the path itself or at any folder above it. */
  private topmost(visible: string): number {
    let last = -1;
    for (let folder = visible; ; folder = path.dirname(folder)) {
      last = Math.max(last, this.byDestination.get(folder) ?? -1);
      if (folder === path.dirname(folder)) return last;
    }
  }

  /** Every path in the sandbox that shows this host path. */
  placesOf(host: string): string[] {
    const places: string[] = [];
    for (let folder = host; ; folder = path.dirname(folder)) {
      for (const index of this.bySource.get(folder) ?? []) {
        const visible = path.join(this.mounts[index]!.destination, path.relative(folder, host));
        if (this.topmost(visible) === index) places.push(visible);
      }
      if (folder === path.dirname(folder)) return places;
    }
  }

  /** The host path behind a path in the sandbox; undefined when no mount of a host folder shows it. */
  hostOf(visible: string): string | undefined {
    const { destination, source } = this.mounts[this.topmost(visible)] ?? {};
    return destination === undefined || source === undefined ? undefined : path.join(source, path.relative(destination, visible));
  }
}

/**
 * /tmp is a private writable tmpfs; /proc, /dev, /sys and /run are kernel or
 * host interfaces that must not be exposed to an isolated shell.
 */
export function isPrivateRuntime(root: string): boolean {
  return root === "/tmp" || root === "/" ||
    ["/proc", "/dev", "/sys", "/run"].some((guard) => root === guard || isInside(root, guard) || isInside(guard, root));
}

/** Masks without those below another masked folder: nothing can be mounted on an empty read-only folder, nor needs to be. */
export function outermostMasks(masks: ReadonlyMap<string, boolean>): Map<string, boolean> {
  const kept = new Map<string, boolean>();
  for (const [visible, directory] of masks) {
    let folder = path.dirname(visible);
    while (folder !== path.dirname(folder) && !masks.get(folder)) folder = path.dirname(folder);
    if (!masks.get(folder)) kept.set(visible, directory);
  }
  return kept;
}

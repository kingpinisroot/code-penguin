// PENGUIN: how many files the sandbox can hide one by one. Bubblewrap accepts a limited number of options, and a mask
// takes some of them at every place that shows the file.

/** Bubblewrap's own limit, which counts its command line as well. */
export const MAX_LAUNCH_OPTIONS = 9_000;
/** Hiding more files than this one by one also makes the start of a command slow. */
const MANY_LINK_MASKS = 1_000;

const FILE_MASK = 3;
const FOLDER_MASK = 4;
/** One protected repository folder: its own mount and up to ten below it. */
const GIT_FOLDER = 35;

export interface MountPlan {
  /** Options left for masks and Git folders. */
  options: number;
  /** At how many places a file of the project can show, and one of the other visible folders. */
  projectViews: number;
  exposedViews: number;
}

export class MountBudget {
  private left: number;
  readonly projectViews: number;
  readonly exposedViews: number;

  constructor(plan: MountPlan = { options: Infinity, projectViews: 1, exposedViews: 1 }) {
    ({ options: this.left, projectViews: this.projectViews, exposedViews: this.exposedViews } = plan);
  }

  spendGitFolders(count: number): void { this.left -= count * GIT_FOLDER; }

  spendMask(directory: boolean, views: number, count = 1): void {
    this.left -= count * views * (directory ? FOLDER_MASK : FILE_MASK);
  }

  /** How many single masks fit beside `folders` folder masks at so many places. */
  singles(views: number, folders = 0): number {
    return Math.max(0, Math.min(MANY_LINK_MASKS, Math.floor((this.left - folders * views * FOLDER_MASK) / (views * FILE_MASK))));
  }

  /** How many masks fit when any of them may be a folder's. */
  masks(views: number): number {
    return Math.max(0, Math.min(MANY_LINK_MASKS, Math.floor(this.left / (views * FOLDER_MASK))));
  }
}

// PENGUIN: worker thread that runs the synchronous workspace scan and launch checks (workspace-scanner.ts starts it).
import { parentPort } from "node:worker_threads";
import { checkLaunch, type FolderCheck, type MountCheck } from "./launch-check.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { scanWorkspace, type ScanRequest } from "./workspace-scan.js";

/** Descriptors of the last scan's Git folders and files; open until the application has mounted them. */
const held: number[] = [];

parentPort!.on("message", (message: ScanRequest | FolderCheck | MountCheck | "release") => {
  for (const fd of held.splice(0)) fs.closeSync(fd);
  if (message !== "release") parentPort!.postMessage("check" in message ? checkLaunch(message) : scanWorkspace(message, held));
});

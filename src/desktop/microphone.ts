export interface MicrophoneRequest {
  permission: string;
  /** Asked by the app window itself, not by another page in its session. */
  own: boolean;
  /** The local server's origin; undefined until it runs. */
  origin: string | undefined;
  url: string | undefined;
  isMainFrame: boolean;
  mediaTypes: readonly (string | undefined)[] | undefined;
}

/** Electron permission check: microphone only, and only for the app's own page. */
export function allowsMicrophone({ permission, own, origin, url, isMainFrame, mediaTypes }: MicrophoneRequest): boolean {
  if (permission !== "media" || !own || !isMainFrame || !origin || !url) return false;
  if (!mediaTypes?.length || mediaTypes.some((type) => type !== "audio")) return false;
  try { return new URL(url).origin === origin; } catch { return false; }
}

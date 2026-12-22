/** One line of a run or event stream. */
export interface StreamEvent {
  type: string;
  data?: unknown;
  seq?: number;
  at?: string | number;
}

export type StreamListener = (event: StreamEvent) => void;

/** The part of a run view that lets an interrupted stream continue. */
export interface StreamView {
  id?: string | null;
  lastSeq: number;
  finished?: boolean;
}

export interface StreamInput {
  /** Idempotency key: only requests that carry one are retried. */
  clientRequestId?: string;
  [key: string]: unknown;
}

export interface ApiClientDeps<Project, View extends StreamView> {
  sessionInProject(project: Project): { id: string } | null | undefined;
  activeProject(): Project;
  markNextRun(result: unknown): Promise<void>;
  reattachRun(view: View, event: StreamListener): Promise<void>;
  /** Read at use: the labels are defined after the client is mounted. */
  readonly reasonLabels: Record<string, string | undefined>;
}

/** Resolves to the parsed JSON body, or to the untouched response when `raw` is true. */
export interface ApiRequest {
  <T = unknown>(path: string, method?: string, data?: unknown, raw?: false, signal?: AbortSignal): Promise<T>;
  (path: string, method: string | undefined, data: unknown, raw: true, signal?: AbortSignal): Promise<Response>;
  /** Modules that pass `raw` as a plain boolean. */
  (path: string, method?: string, data?: unknown, raw?: boolean, signal?: AbortSignal): Promise<unknown>;
}

export interface ApiClient<View extends StreamView> {
  token: string;
  request: ApiRequest;
  sendRequest: ApiRequest;
  stream(path: string, input: StreamInput, event: StreamListener, view?: View | null): Promise<void>;
  readEvents(response: Response, event: StreamListener): Promise<void>;
}

/** Error body of the desktop server. */
interface RequestFailure {
  error?: string;
  code?: string;
  details?: unknown;
  entry?: { reason?: string };
}

export function mountApiClient<Project, View extends StreamView>(deps: ApiClientDeps<Project, View>): ApiClient<View> {
  const { sessionInProject, activeProject, markNextRun, reattachRun } = deps;

  const tokenFromUrl = location.hash.slice(1);
  if (/^[a-f0-9]{64}$/.test(tokenFromUrl)) {
    sessionStorage.setItem("penguin-token", tokenFromUrl);
    history.replaceState(null, "", location.pathname);
  }
  const token = sessionStorage.getItem("penguin-token") ?? "";

  function request<T = unknown>(path: string, method?: string, data?: unknown, raw?: false, signal?: AbortSignal): Promise<T>;
  function request(path: string, method: string | undefined, data: unknown, raw: true, signal?: AbortSignal): Promise<Response>;
  function request(path: string, method?: string, data?: unknown, raw?: boolean, signal?: AbortSignal): Promise<unknown>;
  async function request(path: string, method = "GET", data?: unknown, raw = false, signal?: AbortSignal): Promise<unknown> {
    const session = sessionInProject(activeProject())?.id;
    if (session && /^\/api\/(workspace|git|workbench|search|review|preview)(?:[/?]|$)/.test(path)) {
      if (method === "GET") {
        const url = new URL(path, location.origin);
        if (!url.searchParams.has("session")) url.searchParams.set("session", session);
        path = url.pathname + url.search;
      } else data = { session, ...data as object };
    }
    return sendRequest(path, method, data, raw, signal);
  }

  function sendRequest<T = unknown>(path: string, method?: string, data?: unknown, raw?: false, signal?: AbortSignal): Promise<T>;
  function sendRequest(path: string, method: string | undefined, data: unknown, raw: true, signal?: AbortSignal): Promise<Response>;
  function sendRequest(path: string, method?: string, data?: unknown, raw?: boolean, signal?: AbortSignal): Promise<unknown>;
  async function sendRequest(path: string, method = "GET", data?: unknown, raw = false, signal?: AbortSignal): Promise<unknown> {
    const headers: Record<string, string> = { "X-Penguin-Token": token };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const body = data === undefined ? undefined : JSON.stringify(data);
    // Settings flushed while the window closes must outlive the page. Browsers cap such bodies at 64 KB.
    const keepalive = method === "PUT" && path.startsWith("/api/view-state?") ||
      method !== "GET" && /^\/api\/(preferences|runtime\/settings)\b/.test(path) && (body?.length ?? 0) < 16_000;
    const response = await fetch(path, { method, headers, signal, keepalive, body });
    if (!response.ok) {
      const failure: RequestFailure = await response.json().catch(() => ({}));
      const error = new Error(failure.error ?? deps.reasonLabels[failure.entry?.reason as string] ?? `Request failed (${response.status})`);
      throw Object.assign(error, { code: failure.code, details: failure.details, status: response.status });
    }
    if (raw) return response;
    const result: unknown = await response.json();
    if (method !== "GET") void markNextRun(result);
    return result;
  }

  async function stream(path: string, input: StreamInput, event: StreamListener, view?: View | null): Promise<void> {
    let response: Response;
    try { response = await request(path, "POST", input, true); }
    catch (error) {
      // Retry a lost response only before consuming any stream, with the same
      // idempotency key. A duplicate attaches through the registry instead.
      if (!(error instanceof TypeError) || !input.clientRequestId) throw error;
      response = await request(path, "POST", input, true);
    }
    if (!view) return readEvents(response, event);
    try {
      await readEvents(response, line => {
        event(line);
        if (Number.isInteger(line.seq)) view.lastSeq = line.seq as number;
      });
    } catch (error) {
      if (!view.id || !(error instanceof TypeError || error instanceof SyntaxError || (error as Error).name === "AbortError")) throw error;
    }
    if (view.id && !view.finished) await reattachRun(view, event);
  }

  async function readEvents(response: Response, event: StreamListener): Promise<void> {
    function deliver(line: string): void {
      const parsed: StreamEvent = JSON.parse(line);
      try { event(parsed); }
      catch (error) {
        // A rendering failure cannot be repaired by replaying the same line.
        throw Object.assign(new Error((error as Error).message, { cause: error }), { code: "render_failed" });
      }
    }
    let buffer = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line) deliver(line);
    }
    if (buffer.trim()) deliver(buffer);
  }

  return { token, request, sendRequest, stream, readEvents };
}

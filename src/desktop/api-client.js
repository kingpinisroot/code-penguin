export function mountApiClient(deps) {
  const { sessionInProject, activeProject, markNextRun, reattachRun } = deps;

  const tokenFromUrl = location.hash.slice(1);
  if (/^[a-f0-9]{64}$/.test(tokenFromUrl)) {
    sessionStorage.setItem("penguin-token", tokenFromUrl);
    history.replaceState(null, "", location.pathname);
  }
  const token = sessionStorage.getItem("penguin-token") ?? "";

  async function request(path, method = "GET", data, raw = false, signal) {
    const session = sessionInProject(activeProject())?.id;
    if (session && /^\/api\/(workspace|git|workbench|search|review|preview)(?:[/?]|$)/.test(path)) {
      if (method === "GET") {
        const url = new URL(path, location.origin);
        if (!url.searchParams.has("session")) url.searchParams.set("session", session);
        path = url.pathname + url.search;
      } else data = { session, ...data };
    }
    return sendRequest(path, method, data, raw, signal);
  }

  async function sendRequest(path, method = "GET", data, raw = false, signal) {
    const headers = { "X-Penguin-Token": token };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const body = data === undefined ? undefined : JSON.stringify(data);
    // Settings flushed while the window closes must outlive the page. Browsers cap such bodies at 64 KB.
    const keepalive = method === "PUT" && path.startsWith("/api/view-state?") ||
      method !== "GET" && /^\/api\/(preferences|runtime\/settings)\b/.test(path) && (body?.length ?? 0) < 16_000;
    const response = await fetch(path, { method, headers, signal, keepalive, body });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      const error = new Error(failure.error ?? deps.reasonLabels[failure.entry?.reason] ?? `Request failed (${response.status})`);
      throw Object.assign(error, { code: failure.code, details: failure.details, status: response.status });
    }
    if (raw) return response;
    const result = await response.json();
    if (method !== "GET") void markNextRun(result);
    return result;
  }

  async function stream(path, input, event, view) {
    let response;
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
        if (Number.isInteger(line.seq)) view.lastSeq = line.seq;
      });
    } catch (error) {
      if (!view.id || !(error instanceof TypeError || error instanceof SyntaxError || error.name === "AbortError")) throw error;
    }
    if (view.id && !view.finished) await reattachRun(view, event);
  }

  async function readEvents(response, event) {
    function deliver(line) {
      const parsed = JSON.parse(line);
      try { event(parsed); }
      catch (error) {
        // A rendering failure cannot be repaired by replaying the same line.
        throw Object.assign(new Error(error.message, { cause: error }), { code: "render_failed" });
      }
    }
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line) deliver(line);
    }
    if (buffer.trim()) deliver(buffer);
  }

  return { token, request, sendRequest, stream, readEvents };
}

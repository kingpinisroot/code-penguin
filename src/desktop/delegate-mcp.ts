// PENGUIN: run-scoped local MCP servers for Penguin delegates of an external
// lead. Nothing connects until the first delegation asks for them; every
// delegation shares one connection, and the run closes it when it ends.

export interface DelegateMcp<M> {
  manager?: M;
  /** Credentials those servers use, for redaction. */
  secrets: readonly string[];
}

export interface DelegateMcpLoader<M> {
  /** Connect once (single flight). After `close`, or once the run stopped, nothing new connects. */
  ensure(load: () => Promise<DelegateMcp<M>>): Promise<DelegateMcp<M>>;
  /** Close the connection, waiting for one still in flight so it is closed too. Never throws. */
  close(): Promise<void>;
  readonly closed: boolean;
}

export function delegateMcpLoader<M extends { closeAll(): Promise<void> }>(signal: AbortSignal): DelegateMcpLoader<M> {
  let pending: Promise<DelegateMcp<M>> | undefined;
  let closed = false;
  const ended = () => closed || signal.aborted;
  return {
    ensure(load) {
      if (ended()) {
        return pending ? pending.then(({ secrets }) => ({ secrets }), () => ({ secrets: [] }))
          : Promise.resolve({ secrets: [] });
      }
      return pending ??= (async () => {
        const loaded = await load();
        // The run ended while connecting: never hand out (or leak) a live manager.
        if (loaded.manager && ended()) {
          await loaded.manager.closeAll().catch(() => undefined);
          return { secrets: loaded.secrets };
        }
        return loaded;
      })();
    },
    async close() {
      closed = true;
      const loaded = await pending?.catch(() => undefined);
      await loaded?.manager?.closeAll().catch(() => undefined);
    },
    get closed() { return ended(); },
  };
}

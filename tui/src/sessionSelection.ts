export class SessionSelection {
  private selection: { id?: string } = {};
  private latestLoad = 0;

  get current() { return this.selection; }

  select(id?: string) {
    this.selection = { id };
  }

  async load<T>(id: string, fetch: () => Promise<T>, apply: (session: T) => void, fail: (error: unknown) => void) {
    const selection = this.selection;
    if (selection.id !== id) return;
    const load = ++this.latestLoad;
    const isCurrent = () => selection === this.selection && load === this.latestLoad;
    try {
      const session = await fetch();
      if (isCurrent()) apply(session);
    } catch (error) {
      if (isCurrent()) fail(error);
    }
  }
}

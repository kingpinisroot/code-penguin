// Takes back the changes to the window's look since the first edit. It only remembers: the settings page saves what `undo`
// returns through the same queue as every other edit, so two writes never run side by side. No DOM and no network.

export interface AppearanceUndo<S> {
  /** Call before each edit with the look as it is. Only the first one counts, until the changes are kept or taken back. */
  begin(snapshot: S): void;
  /** The look after an edit. Going back to the first look by hand leaves nothing to undo. */
  changed(current: S): void;
  readonly canUndo: boolean;
  /** The look to restore, or null when there is nothing to undo or a restore is still being saved. */
  undo(): S | null;
  /** The write that carries the restored look has ended. Not for other writes. After a failure `undo` works again. */
  settled(ok: boolean): void;
  /** The user keeps the changes. */
  keep(): void;
  /** The first look cannot be restored any more, for example because its theme or wallpaper was removed. */
  invalidate(): void;
}

/** `S` is plain data that the caller does not change afterwards. */
export function createAppearanceUndo<S>(equal: (a: S, b: S) => boolean): AppearanceUndo<S> {
  /** `replaced`: the look that the running restore takes back. */
  let edit: { first: S; current: S; replaced?: { look: S } } | null = null;

  const canUndo = () => edit !== null && !edit.replaced && !equal(edit.current, edit.first);
  const forget = () => { edit = null; };

  return {
    begin(snapshot) { edit ??= { first: snapshot, current: snapshot }; },
    changed(current) { if (edit) edit.current = current; },
    get canUndo() { return canUndo(); },
    undo() {
      if (!edit || !canUndo()) return null;
      edit.replaced = { look: edit.current };
      edit.current = edit.first;
      return edit.first;
    },
    settled(ok) {
      if (!edit?.replaced) return;
      const { look } = edit.replaced;
      delete edit.replaced;
      // An edit made meanwhile starts from the restored look, so that stays the one to go back to.
      if (!equal(edit.current, edit.first)) return;
      if (ok) forget();
      else edit.current = look;
    },
    keep: forget,
    invalidate: forget,
  };
}

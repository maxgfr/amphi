// A text being edited. It starts from what is stored when the edit starts, not
// from what the screen showed first (a sync, another tab or a new version may
// have changed it since), and it is kept until it is saved or cancelled:
// leaving the screen and coming back finds it again, and closing the tab asks.

import { useState } from "react";
import { tr } from "../i18n.ts";

/** Why a text was not saved (no room left for this site, usually), with where it still is. */
export const notSaved = (e: unknown): string =>
  `${tr("This could not be saved, copy it before you leave: ", "Ceci n'a pas pu être enregistré, copiez-le avant de partir : ", "Dies konnte nicht gespeichert werden, kopieren Sie es, bevor Sie gehen: ")}${e instanceof Error ? e.message : String(e)}`;

interface Edit {
  text: string;
  /** What was stored when the edit started. */
  before: string;
}

const kept = new Map<string, Edit>();
const changed = (e: Edit | undefined) => !!e && e.text !== e.before;

function ask(e: BeforeUnloadEvent) {
  if ([...kept.values()].some(changed)) e.preventDefault();
}

/** `current` is the stored text of what `id` names; `text` is undefined while it is not being edited. */
export function useEdit(id: string, current: string) {
  const [edit, setEdit] = useState(() => (changed(kept.get(id)) ? kept.get(id) : undefined));
  const keep = (next: Edit | undefined) => {
    if (next) kept.set(id, next);
    else kept.delete(id);
    if (kept.size) window.addEventListener("beforeunload", ask);
    else window.removeEventListener("beforeunload", ask);
    setEdit(next);
  };
  return {
    text: edit?.text,
    before: edit?.before,
    start: () => keep({ text: current, before: current }),
    change: (text: string) => keep({ text, before: edit?.before ?? current }),
    end: () => keep(undefined),
  };
}

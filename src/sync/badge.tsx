// The shell's sync icon: shown once a repository is connected, it says how
// sync stands and leads to its settings.

import { useEffect } from "react";
import { count, relative, useLang } from "../i18n.ts";
import { go, href } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { toast } from "../ui/toast.ts";
import { startAutoSync, useSyncStatus } from "./run.ts";

export function SyncBadge() {
  const s = useSyncStatus();
  const { t, lang } = useLang();
  useEffect(() => {
    startAutoSync();
  }, []);
  const paused = Boolean(s.config) && s.error?.kind === "public";
  const why = t("Sync is paused: the repository is public, anyone can see it.", "La synchro est en pause : le dépôt est public, tout le monde peut le voir.", "Die Synchronisierung pausiert: Das Repository ist öffentlich, jeder kann es sehen.");
  useEffect(() => {
    // Sync worked until now: said wherever the student is, not only in Settings.
    if (paused) toast({ text: why, action: { label: t("See", "Voir", "Ansehen"), run: () => go(href.settings("sync")) }, ms: 20_000 });
  }, [paused]);
  if (!s.config) return null;
  const state = s.running ? "busy" : s.error || s.problems?.length ? "error" : s.pending > 0 ? "waiting" : "ok";
  const label =
    state === "busy"
      ? t("Syncing…", "Synchronisation…", "Synchronisierung…")
      : paused
        ? why
        : s.problems?.length && !s.error
          ? t("Synced in part: some files could not be read", "Synchronisé en partie : des fichiers sont illisibles", "Teilweise synchronisiert: Einige Dateien sind nicht lesbar")
          : state === "error"
            ? t("Sync failed", "La synchro a échoué", "Synchronisierung fehlgeschlagen")
            : state === "waiting"
              ? count(s.pending, ["change waiting to sync", "changes waiting to sync"], ["modification à synchroniser", "modifications à synchroniser"], ["Änderung wartet auf Sync", "Änderungen warten auf Sync"], lang)
              : s.at
                ? t(`Synced ${relative(s.at, Date.now(), lang)}`, `Synchronisé ${relative(s.at, Date.now(), lang)}`, `Synchronisiert ${relative(s.at, Date.now(), lang)}`)
                : t("Sync", "Synchro", "Sync");
  return (
    <a className="button icon-button sync-badge" data-state={state} href={href.settings("sync")} aria-label={label} title={label}>
      <Icon name="cloud" />
    </a>
  );
}

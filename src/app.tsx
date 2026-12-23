import { useKeyVault } from "llm-connect/react";
import { Fragment, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LANGS, setLang, useLang } from "./i18n.ts";
import { applyUpdate, dismissUpdate, useWaitingUpdate } from "./pwa.ts";
import { type Route, href, useRoute } from "./router.ts";
import { Courses } from "./screens/courses.tsx";
import { CourseScreen } from "./screens/course.tsx";
import { LessonScreen } from "./screens/lesson.tsx";
import { SourceScreen } from "./screens/source.tsx";
import { Today } from "./screens/today.tsx";
import { Unlock } from "./screens/unlock.tsx";
import { loadVault, vault } from "./secrets.ts";
import { readLocal, writeLocal } from "./storage.ts";
import { list } from "./data/db.ts";
import { useLive, useStorageRefused } from "./data/hooks.ts";
import { SyncBadge } from "./sync/badge.tsx";
import { CitationSheet } from "./ui/citation-sheet.tsx";
import { courseHue, useOpenCourseId } from "./ui/hue.ts";
import { Icon, type IconName } from "./ui/icons.tsx";
import { Notice } from "./ui/kit.tsx";
import { dismiss, hold, resume, useToasts } from "./ui/toast.ts";

// Screens that pull in the AI SDK, recorders or exporters load when opened.
const ArtifactScreen = lazy(() => import("./screens/artifact.tsx").then((m) => ({ default: m.ArtifactScreen })));
const Settings = lazy(() => import("./screens/settings.tsx").then((m) => ({ default: m.Settings })));
const Discover = lazy(() => import("./screens/discover.tsx").then((m) => ({ default: m.Discover })));
const TrashScreen = lazy(() => import("./screens/trash.tsx").then((m) => ({ default: m.TrashScreen })));
const Record = lazy(() => import("./screens/record.tsx").then((m) => ({ default: m.RecordScreen })));

type Theme = "system" | "light" | "dark";
const THEME_KEY = "amphi-theme";

function useTheme(): [boolean, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (readLocal(THEME_KEY) as Theme | null) ?? "system");
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSystemDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    writeLocal(THEME_KEY, theme);
  }, [theme]);
  const dark = theme === "dark" || (theme === "system" && systemDark);
  return [dark, () => setTheme(dark ? "light" : "dark")];
}

const section = (r: Route): string => {
  if (r.page === "course" || r.page === "lesson" || r.page === "source" || r.page === "artifact" || r.page === "record" || r.page === "trash") return "courses";
  // Discover lives in Today, unless a course sent the student there.
  if (r.page === "discover") return r.courseId ? "courses" : "today";
  return r.page;
};

function Screen({ route }: { route: Route }): ReactNode {
  switch (route.page) {
    case "today":
      return <Today />;
    case "courses":
      return <Courses />;
    case "discover":
      return <Discover key={`${route.courseId}/${route.conceptId}/${route.refresh}`} target={{ courseId: route.courseId, conceptId: route.conceptId, refresh: route.refresh }} />;
    case "course":
      return <CourseScreen key={route.id} id={route.id} tab={route.tab} />;
    case "lesson":
      return <LessonScreen key={route.id} id={route.id} tab={route.tab} />;
    case "source":
      return <SourceScreen key={route.id} id={route.id} at={route.at} />;
    case "artifact":
      return <ArtifactScreen key={route.id} id={route.id} />;
    case "record":
      return <Record courseId={route.courseId} lessonId={route.lessonId} />;
    case "settings":
      return <Settings section={route.section} />;
    case "trash":
      return <TrashScreen />;
  }
}

export function App() {
  const route = useRoute();
  const { lang, t } = useLang();
  const [dark, toggleTheme] = useTheme();
  const { state: vaultState } = useKeyVault(vault);
  useEffect(() => {
    void loadVault();
    // Idle means without a touch or a key anywhere, not only without a use of the keys.
    let last = 0;
    const active = () => {
      if (Date.now() - last < 30_000) return;
      last = Date.now();
      vault.touch();
    };
    addEventListener("pointerdown", active, true);
    addEventListener("keydown", active, true);
    return () => {
      removeEventListener("pointerdown", active, true);
      removeEventListener("keydown", active, true);
    };
  }, []);
  // Recording needs no key, and must be stopped without one after a long lecture.
  const locked = vaultState === "locked" && route.page !== "record";
  // Once open, a screen stays under the question, with what was being written there; the settings show the keys, so they go.
  const [wasOpen, setWasOpen] = useState(false);
  useEffect(() => {
    if (vaultState === "unlocked") setWasOpen(true);
  }, [vaultState]);
  const over = wasOpen && route.page !== "settings";
  useEffect(() => {
    document.getElementById("main")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [route.page, (route as { id?: string }).id]);

  const nav: { id: string; href: string; icon: IconName; label: string }[] = [
    { id: "today", href: href.today(), icon: "home", label: t("Today", "Aujourd'hui", "Heute") },
    { id: "courses", href: href.courses(), icon: "book", label: t("Courses", "Cours", "Kurse") },
    { id: "settings", href: href.settings(), icon: "settings", label: t("Settings", "Réglages", "Einstellungen") },
  ];
  const current = section(route);

  return (
    <div className="shell">
      <a className="skip" href="#main" onClick={(e) => (e.preventDefault(), document.getElementById("main")?.focus())}>
        {t("Skip to content", "Aller au contenu", "Zum Inhalt springen")}
      </a>
      <header className="rail">
        <a className="wordmark" href={href.today()}>
          amphi
        </a>
        <nav aria-label={t("Main", "Principale", "Hauptnavigation")}>
          {nav.map((n) => (
            <Fragment key={n.id}>
              <a href={n.href} aria-current={current === n.id ? "page" : undefined}>
                <Icon name={n.icon} />
                <span>{n.label}</span>
              </a>
              {n.id === "courses" ? <RailCourses /> : null}
            </Fragment>
          ))}
        </nav>
        <div className="rail-tools">
          <div className="segmented small" role="group" aria-label={t("Language", "Langue", "Sprache")}>
            {LANGS.map((l) => (
              <button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          <SyncBadge />
          <button type="button" className="icon-button" onClick={toggleTheme} aria-label={dark ? t("Light theme", "Thème clair", "Helles Design") : t("Dark theme", "Thème sombre", "Dunkles Design")}>
            <Icon name={dark ? "sun" : "moon"} />
          </button>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        <StorageNotice />
        {locked && !over ? (
          <Unlock />
        ) : (
          <Suspense fallback={<div className="page" aria-busy="true" />}>
            <Screen route={route} />
          </Suspense>
        )}
      </main>
      <CitationSheet />
      {locked && over ? <UnlockSheet /> : null}
      <ToastRegion />
    </div>
  );
}

/** Screens cannot show what the browser does not let them read: this says why they stay empty. */
function StorageNotice() {
  const { t } = useLang();
  if (!useStorageRefused()) return null;
  return (
    <div className="page">
      <Notice kind="error">
        {t(
          "amphi cannot read or write in this browser's storage, where your courses are kept. Allow this site to store data (a private window or a browser setting may block it), free some space, or close the other amphi tabs, then reload. amphi deleted nothing.",
          "amphi ne peut ni lire ni écrire dans le stockage de ce navigateur, où sont gardés vos cours. Autorisez ce site à enregistrer des données (une fenêtre privée ou un réglage du navigateur peut le bloquer), libérez de l'espace ou fermez les autres onglets d'amphi, puis rechargez. amphi n'a rien supprimé.",
          "amphi kann den Speicher dieses Browsers, in dem Ihre Kurse liegen, weder lesen noch beschreiben. Erlauben Sie dieser Website, Daten zu speichern (ein privates Fenster oder eine Browser-Einstellung kann es blockieren), geben Sie Speicherplatz frei oder schließen Sie die anderen amphi-Tabs, und laden Sie dann neu. amphi hat nichts gelöscht.",
        )}
      </Notice>
      <div className="row">
        <button type="button" className="primary" onClick={() => location.reload()}>
          {t("Reload", "Recharger", "Neu laden")}
        </button>
      </div>
    </div>
  );
}

/** Asked again after the idle time, above everything else on the screen; it only leaves once unlocked. */
function UnlockSheet() {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const open = () => ref.current && !ref.current.open && ref.current.showModal();
  useLayoutEffect(() => {
    const d = ref.current;
    open();
    // Closed rather than only removed: the focus goes back where it was.
    return () => d?.close();
  }, []);
  return (
    <dialog ref={ref} className="sheet" aria-label={t("Unlock your keys", "Déverrouiller vos clés", "Schlüssel entsperren")} onCancel={(e) => e.preventDefault()} onClose={open}>
      <Unlock />
    </dialog>
  );
}

/** The courses filed under Courses, each behind its divider tab; the open one stands out. */
function RailCourses() {
  const open = useOpenCourseId();
  const courses = useLive(async () => (await list("courses")).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8), ["courses"], []);
  if (!courses?.length) return null;
  return (
    <ul className="rail-courses">
      {courses.map((c) => (
        <li key={c.id} data-hue={courseHue(c)}>
          <a href={href.course(c.id)} className={c.id === open ? "open" : undefined} aria-current={c.id === open ? "true" : undefined}>
            <span className="rail-tab" aria-hidden="true" />
            <span>{c.title}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * Messages at the bottom: a deletion to undo, and a new version installed and
 * waiting, which takes over when the student reloads, never under them.
 */
function ToastRegion() {
  const { t } = useLang();
  const waiting = useWaitingUpdate();
  const toasts = useToasts();
  return (
    <div className="toast-region" aria-live="polite">
      {toasts.map((x) => (
        <div key={x.id} className="toast" onPointerEnter={() => hold(x.id)} onPointerLeave={() => resume(x.id)} onFocus={() => hold(x.id)} onBlur={() => resume(x.id)}>
          <span>{x.text}</span>
          <span className="toast-actions">
            {x.action ? (
              <button
                type="button"
                className="primary small"
                onClick={() => {
                  dismiss(x.id);
                  void x.action?.run();
                }}
              >
                {x.action.label}
              </button>
            ) : null}
            <button type="button" className="icon-button" aria-label={t("Close", "Fermer", "Schließen")} onClick={() => dismiss(x.id)}>
              <Icon name="x" size={16} />
            </button>
          </span>
        </div>
      ))}
      {waiting ? (
        <div className="toast">
          <span>{t("A new version of amphi is ready.", "Une nouvelle version d'amphi est prête.", "Eine neue Version von amphi ist bereit.")}</span>
          <span className="toast-actions">
            <button type="button" className="link" onClick={dismissUpdate}>
              {t("Later", "Plus tard", "Später")}
            </button>
            <button type="button" className="primary small" onClick={applyUpdate}>
              {t("Reload", "Recharger", "Neu laden")}
            </button>
          </span>
        </div>
      ) : null}
    </div>
  );
}

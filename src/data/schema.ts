// What amphi keeps. IndexedDB is the source of truth on each device; sync
// (src/sync) writes the same records to the user's repository. Every record
// carries its own times, and a deletion is a tombstone (`deletedAt`) so it
// reaches the other devices. Deleting in the interface first moves a record to
// the trash (`trashedAt`), an ordinary synced edit; the tombstone comes when the
// trash is emptied or after TRASH_DAYS.

export type Id = string;

export interface Base {
  id: Id;
  createdAt: number;
  updatedAt: number;
  /** Set when deleted: the record stays as a tombstone so the deletion syncs. */
  deletedAt?: number;
  /** Set when moved to the trash: hidden everywhere, restorable until purged. */
  trashedAt?: number;
  /** The course or lesson this record went to the trash with: it comes back and goes with it. */
  trashedWith?: Id;
}

/** How long the trash keeps what it holds. */
export const TRASH_DAYS = 30;

/** A course the student follows, or a topic they discover on their own: both hold lessons, sources and the Studio. */
export interface Course extends Base {
  kind: "course" | "topic";
  title: string;
  emoji?: string;
  /** Divider colour, 0 to 6 (src/ui/hue.ts); derived from the id when unset. */
  hue?: number;
  /** Spoken and written language of the material (BCP 47, "fr"); the interface's when unset. */
  language?: string;
  /** YYYY-MM-DD. */
  examDate?: string;
  /** Topics: what the student wants (exam, general knowledge, project) and their level. */
  goal?: string;
  level?: string;
  /** Topics: what the student started from in Discover (a topic, a question, a work, a skill). */
  seed?: "topic" | "question" | "work" | "skill";
  /** When Discover last searched the web for this course's sources. */
  searchedAt?: number;
  /** Part of the demo (Settings), which removes it in one go. */
  demo?: boolean;
}

export interface Lesson extends Base {
  courseId: Id;
  title: string;
  /** YYYY-MM-DD. */
  date?: string;
  order: number;
  /** A lesson of a learning path (Progress): the concepts it teaches, and what the student can do after it. */
  conceptIds?: Id[];
  goal?: string;
}

export interface SourcePage {
  /** 1-based page number. */
  n: number;
  text: string;
}

export interface Segment {
  /** Seconds. */
  start: number;
  end: number;
  text: string;
}

export interface TranscriptData {
  language?: string;
  duration?: number;
  engine?: string;
  segments: Segment[];
}

export interface Marker {
  /** Seconds into the recording. */
  t: number;
  label?: string;
}

export type SourceKind = "pdf" | "text" | "audio" | "video" | "recording" | "web";
export type SourceStatus = "ready" | "pending" | "transcribing" | "error";

export interface Source extends Base {
  courseId: Id;
  lessonId?: Id;
  kind: SourceKind;
  title: string;
  mime?: string;
  size?: number;
  /** The original file (PDF, audio, video), in the blob store. */
  blobId?: Id;
  /** Where a web source came from (Discover). */
  url?: string;
  /** PDF text, page by page. */
  pages?: SourcePage[];
  /** Markdown text (notes, pasted text, web sources). */
  text?: string;
  /** Audio, video and recordings, once transcribed. */
  transcript?: TranscriptData;
  /** Moments marked as important while recording. */
  markers?: Marker[];
  /** Seconds, for media. */
  duration?: number;
  status: SourceStatus;
  error?: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  at: number;
  /** Answers: the sources in the order their labels number them (S1 = the first). */
  sourceIds?: Id[];
}

export interface Chat extends Base {
  courseId: Id;
  lessonId?: Id;
  /** "tutor": a Socratic session on one concept (Progress). */
  mode: "chat" | "tutor";
  conceptId?: Id;
  title: string;
  messages: ChatMessage[];
  /** The exchange's summary (Markdown), kept as a note. */
  summary?: string;
  summarizedAt?: number;
}

export const ARTIFACT_TYPES = ["report", "mindmap", "quiz", "flashcards", "infographic", "slides", "audio", "podcast", "video"] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/** Something the Studio produced from sources: its data is the type's own JSON (see src/studio/<type>.ts). */
export interface Artifact<D = unknown> extends Base {
  courseId: Id;
  lessonId?: Id;
  type: ArtifactType;
  title: string;
  /** The sources it was made from. */
  sourceIds: Id[];
  /** The generation settings (length, tone, level…), per type. */
  options: Record<string, unknown>;
  language?: string;
  data: D;
  /** Rendered media (audio, video…), name → blob id. */
  media?: Record<string, Id>;
  status: "working" | "ready" | "error";
  error?: string;
  /** Bumped on each regeneration. */
  version: number;
}

/** A notion to master, in the order to learn it (Progress). */
export interface Concept extends Base {
  courseId: Id;
  title: string;
  summary: string;
  order: number;
  prerequisites: Id[];
  /** A sub-concept's concept (Discover's "dig deeper"); it is also among its prerequisites. */
  parentId?: Id;
  /** Citation labels into the sources ("S1 p.3"). */
  refs: string[];
}

/** One sign of how well a concept is known: a quiz answer, a flashcard, a self-assessment, a tutor session. */
export interface StudyEvent extends Base {
  courseId: Id;
  conceptId?: Id;
  artifactId?: Id;
  kind: "quiz" | "card" | "self" | "tutor";
  /** The concept's name as the quiz or card states it, when no concept record is linked yet. */
  concept?: string;
  /** 0 (not known) to 1 (known). */
  score: number;
  at: number;
}

export interface BlobRecord {
  /** sha-256 of the bytes, hex: the same file is stored once. */
  id: Id;
  mime: string;
  size: number;
  data: Blob;
  createdAt: number;
}

export interface Tables {
  courses: Course;
  lessons: Lesson;
  sources: Source;
  chats: Chat;
  artifacts: Artifact;
  concepts: Concept;
  events: StudyEvent;
}
export type Table = keyof Tables;
export const TABLES: readonly Table[] = ["courses", "lessons", "sources", "chats", "artifacts", "concepts", "events"];

/** A deleted record: its id and times, and nothing of what it held. */
export const tombstone = (r: Base): Base => ({ id: r.id, createdAt: r.createdAt, updatedAt: r.updatedAt, deletedAt: r.deletedAt });

/** Blob ids a record points to (a source's file, an artifact's media…): any string that is a sha-256. */
export function blobRefs(r: unknown, out = new Set<string>()): Set<string> {
  if (typeof r === "string") {
    if (/^[0-9a-f]{64}$/.test(r)) out.add(r);
  } else if (Array.isArray(r)) for (const x of r) blobRefs(x, out);
  else if (r && typeof r === "object") for (const x of Object.values(r)) blobRefs(x, out);
  return out;
}

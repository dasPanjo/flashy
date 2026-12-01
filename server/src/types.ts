export type Direction = "forward" | "backward";

export interface Project {
  id: string;
  name: string;
  createdAt: string;
}

export interface Deck {
  id: string;
  projectId: string;
  name: string;
  createdAt: string;
}

export interface CardStat {
  direction: Direction;
  correctCount: number;
  incorrectCount: number;
}

export type CardType = "basic" | "type_answer" | "choice" | "truefalse" | "cloze";

export interface ChoiceOption {
  text: string;
  correct: boolean;
}

export interface CardData {
  /** choice: Auswahlmöglichkeiten */
  options?: ChoiceOption[];
  /** choice: Mehrfachauswahl erlaubt */
  multi?: boolean;
  /** type_answer: zusätzlich akzeptierte Antwortvarianten */
  answers?: string[];
  /** truefalse: die korrekte Aussage */
  answer?: boolean;
}

export interface Card {
  id: string;
  deckId: string;
  front: string;
  back: string;
  bidirectional: boolean;
  type: CardType;
  data: CardData | null;
  createdAt: string;
  updatedAt: string;
  stats: CardStat[];
}

export type MasteryLevel = "empty" | "weak" | "moderate" | "good" | "excellent";

export interface MasteryBuckets {
  new: number;
  learning: number;
  known: number;
  mastered: number;
}

export interface MasterySummary {
  itemCount: number;
  masteryPercent: number;
  masteryLabel: MasteryLevel;
  buckets: MasteryBuckets;
}

export interface DeckStats extends MasterySummary {
  deckId: string;
}

export interface ProjectStats extends MasterySummary {
  projectId: string;
  deckCount: number;
  cardCount: number;
}

// ---------- Sync ----------

export interface SnapshotCounts {
  projects: number;
  decks: number;
  cards: number;
}

export interface Snapshot {
  formatVersion: number;
  deviceName: string;
  updatedAt: string;
  counts: SnapshotCounts;
  data: {
    projects: Project[];
    decks: Deck[];
    cards: Card[];
    /** Nur bewertete Prüfungen (Historie); ab formatVersion 3. */
    exams?: Exam[];
    /** Antwort-Historie; optional, ältere Stände kennen sie nicht. */
    reviews?: Review[];
    /** FSRS-Zustand je Lernrichtung; optional, ältere Stände kennen ihn nicht. */
    schedules?: CardSchedule[];
  };
}

// ---------- Antwort-Historie & FSRS-Planung ----------

/** 1 Again, 2 Hard, 3 Good, 4 Easy. */
export type Rating = 1 | 2 | 3 | 4;

/** Eine einzelne Antwort. Zeitpunkte in ms seit Epoch. */
export interface Review {
  id: string;
  cardId: string;
  direction: Direction;
  rating: Rating;
  durationMs: number | null;
  /** "flashy" oder "game:<name>" für andere Clients. */
  source: string;
  modality: string | null;
  givenAnswer: string | null;
  /** ID der Karte, mit der verwechselt wurde. */
  confusedWith: string | null;
  variantSeed: number | null;
  hintsUsed: number | null;
  ts: number;
}

/** FSRS-Zustand einer Lernrichtung. Zeitpunkte in ms seit Epoch. */
export interface CardSchedule {
  cardId: string;
  direction: Direction;
  stability: number;
  difficulty: number;
  due: number;
  /** null = aus altem Lernstand übernommen, noch nie mit FSRS wiederholt. */
  lastReview: number | null;
  reps: number;
  lapses: number;
  /** FSRS-State: 0 New, 1 Learning, 2 Review, 3 Relearning. */
  state: number;
}

export interface DueItem {
  card: Card;
  direction: Direction;
  /** null bei neuen, noch nie geplanten Items. */
  schedule: CardSchedule | null;
  /** Wie lange schon überfällig (ms); 0 bei neuen Items. */
  overdueMs: number;
}

export interface DueResponse {
  now: number;
  /** Fällige Items, das überfälligste zuerst. */
  due: DueItem[];
  /** Neue Items bis zum Budget, älteste Karten zuerst. */
  new: DueItem[];
  /** Gesamtzahlen vor der Begrenzung. */
  counts: { due: number; new: number };
}

/** FSRS-Zustand eines Items samt Stapel, für Clients, die alle Karten brauchen. */
export interface ProjectSchedule extends CardSchedule {
  deckId: string;
}

export interface ProjectSchedulesResponse {
  now: number;
  /** Nur Items mit Planung; neue, nie beantwortete Items fehlen. */
  schedules: ProjectSchedule[];
}

/** Zusammenfassung eines Standes, wie sie im Konflikt-Popup angezeigt wird. */
export interface SnapshotSummary {
  deviceName: string;
  updatedAt: string;
  counts: SnapshotCounts;
}

export interface ConflictInfo {
  local: SnapshotSummary;
  remote: SnapshotSummary;
  /** Welcher Stand ist der zeitlich jüngere? */
  newer: "local" | "remote";
}

export type SyncStateName = "disabled" | "idle" | "syncing" | "conflict" | "error";

export interface SyncStatus {
  state: SyncStateName;
  dirty: boolean;
  lastSyncedAt: string | null;
  error: string | null;
  conflict: ConflictInfo | null;
  dataVersion: number;
}

export interface SyncConfigView {
  configured: boolean;
  owner: string | null;
  repo: string | null;
  branch: string | null;
  path: string;
  hasToken: boolean;
  githubLogin: string | null;
  deviceName: string;
  autoSync: boolean;
  intervalMinutes: number;
}

export interface RepoOption {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  updatedAt: string;
}

// ---------- LLM-Anbindung ----------

/**
 * Provider für die Prüfungs-Features. Beide sprechen die OpenAI-kompatible
 * Chat-Completions-Schnittstelle -- `github_models` ist nur ein Preset mit
 * fester Basis-URL, dessen "Key" ein GitHub-PAT mit Models-Zugriff ist.
 */
export type LlmProvider = "openai_compatible" | "github_models";

/** Nach außen (Client) sichtbare LLM-Konfiguration -- ohne den Key selbst. */
export interface LlmConfigView {
  configured: boolean;
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

// ---------- Allgemeine Einstellungen ----------

/** `theme`/`lang` `null` heißt: server-seitig noch nicht gesetzt -- Client entscheidet lokal (z.B. OS-Präferenz). */
export interface GeneralConfigView {
  theme: "light" | "dark" | "system" | null;
  lang: "de" | "en" | null;
  confirmUnsavedChanges: boolean;
}

// ---------- Prüfungen ----------

export type ExamStatus =
  | "draft" // wird konfiguriert
  | "generating" // LLM erstellt die Prüfung
  | "ready" // fertig erstellt, noch nicht gestartet
  | "in_progress" // Timer läuft, User bearbeitet (nur lokal/gerätegebunden)
  | "submitted" // abgegeben, wartet auf Bewertung
  | "grading" // LLM bewertet
  | "graded" // fertig bewertet (Historie, wird gesynct)
  | "error";

/** Ein abgefragtes Thema -- entspricht einem Stapel im Projekt. */
export interface ExamTopic {
  deckId: string;
  name: string;
  /** Vom User vergebene Punkte für dieses Thema (null = automatisch verteilen). */
  points: number | null;
}

export interface ExamConfig {
  /** Ausgewählte Stapel (= Themen). */
  deckIds: string[];
  /** Explizit ausgewählte Karten; null = alle Karten der Themen. */
  cardIds: string[] | null;
  topics: ExamTopic[];
  /** 0 = alles 1:1 abfragen, 1 = alles Transfer-/Anwendungsaufgaben. */
  transferRatio: number;
  /** Karten, die explizit 1:1 abgefragt werden sollen. */
  directCardIds: string[];
  answerFormat: "text" | "mc" | "mixed";
  /** MC-Anteil bei "mixed" (0..1). */
  mcRatio: number;
  durationSeconds: number;
  totalPoints: number;
  /** Punkte pro Thema getrennt vergeben statt Gesamtpunktzahl aufteilen. */
  perTopicPoints: boolean;
  subject: string;
  allowedAids: string;
  language: "de" | "en" | "auto";
}

export type ExamTaskFormat = "text" | "mc";

/** Eine einzelne Aufgabe der erstellten Prüfung. */
export interface ExamTask {
  id: string;
  topicDeckId: string | null;
  format: ExamTaskFormat;
  prompt: string;
  /** Nur bei MC-Aufgaben. */
  options?: string[];
  /** Musterlösung / Bewertungskriterien -- vor Abgabe nie an den Client gesynct. */
  expected?: string;
  points: number;
}

export interface ExamPaper {
  subject: string;
  topicNames: string[];
  totalPoints: number;
  durationSeconds: number;
  allowedAids: string;
  tasks: ExamTask[];
}

/** Bewertung einer einzelnen Aufgabe. */
export interface ExamTaskResult {
  taskId: string;
  awardedPoints: number;
  maxPoints: number;
  comment: string;
}

export interface ExamResult {
  taskResults: ExamTaskResult[];
  totalAwarded: number;
  totalPoints: number;
  /** Freitext: welche Themen sitzen, wo ist Verbesserungspotenzial. */
  feedback: string;
}

export interface Exam {
  id: string;
  projectId: string;
  deckId: string | null;
  title: string;
  status: ExamStatus;
  config: ExamConfig;
  paper: ExamPaper | null;
  answers: Record<string, string> | null;
  result: ExamResult | null;
  /** Gerät, auf dem die Prüfung gestartet wurde (Bindung laufender Prüfungen). */
  boundDevice: string | null;
  startedAt: string | null;
  durationSeconds: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

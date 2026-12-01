import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyReview, type ReviewRating, type ScheduleState, seedFromLevel } from "./fsrs";
import { decryptSecret, encryptSecret, isEncrypted } from "./secretBox";
import type {
  Card,
  CardData,
  CardSchedule,
  CardStat,
  CardType,
  Deck,
  DeckStats,
  Direction,
  DueItem,
  DueResponse,
  Exam,
  ExamConfig,
  ExamPaper,
  ExamResult,
  ExamStatus,
  LlmProvider,
  MasteryBuckets,
  MasteryLevel,
  MasterySummary,
  Project,
  ProjectSchedule,
  ProjectSchedulesResponse,
  ProjectStats,
  Rating,
  Review,
} from "./types";

const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "..", "data");
fs.mkdirSync(dataDir, { recursive: true });

export const mediaDir = path.join(dataDir, "media");
fs.mkdirSync(mediaDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, "flashy.db"));
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS decks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
    front TEXT NOT NULL,
    back TEXT NOT NULL,
    bidirectional INTEGER NOT NULL DEFAULT 1,
    type TEXT NOT NULL DEFAULT 'basic',
    data TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS card_stats (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('forward', 'backward')),
    correct_count INTEGER NOT NULL DEFAULT 0,
    incorrect_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (card_id, direction)
  );

  CREATE TABLE IF NOT EXISTS media (
    hash TEXT PRIMARY KEY,
    ext TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_decks_project ON decks(project_id);
  CREATE INDEX IF NOT EXISTS idx_cards_deck ON cards(deck_id);
  CREATE INDEX IF NOT EXISTS idx_card_stats_card ON card_stats(card_id);

  CREATE TABLE IF NOT EXISTS sync_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT,
    repo TEXT,
    branch TEXT,
    path TEXT NOT NULL DEFAULT 'flashy-data.json',
    token TEXT,
    github_login TEXT,
    device_name TEXT,
    auto_sync INTEGER NOT NULL DEFAULT 1,
    interval_minutes INTEGER NOT NULL DEFAULT 5
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 0,
    synced_revision INTEGER NOT NULL DEFAULT 0,
    data_version INTEGER NOT NULL DEFAULT 0,
    remote_sha TEXT,
    last_synced_at TEXT,
    last_error TEXT,
    pending_conflict TEXT
  );

  CREATE TABLE IF NOT EXISTS llm_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    provider TEXT NOT NULL DEFAULT 'openai_compatible',
    base_url TEXT NOT NULL DEFAULT '',
    api_key TEXT,
    model TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS general_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    theme TEXT,
    lang TEXT,
    confirm_unsaved INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    deck_id TEXT REFERENCES decks(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    config TEXT NOT NULL,
    paper TEXT,
    answers TEXT,
    result TEXT,
    bound_device TEXT,
    started_at TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_exams_project ON exams(project_id);
  CREATE INDEX IF NOT EXISTS idx_exams_deck ON exams(deck_id);

  -- Eine Zeile pro Antwort (append-only). Zeitpunkte in ms seit Epoch.
  CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('forward', 'backward')),
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
    duration_ms INTEGER,
    source TEXT NOT NULL DEFAULT 'flashy',
    modality TEXT,
    given_answer TEXT,
    confused_with TEXT,
    variant_seed INTEGER,
    hints_used INTEGER,
    ts INTEGER NOT NULL
  );

  -- FSRS-Zustand je Lernrichtung. Fehlt eine Zeile, ist das Item "neu".
  CREATE TABLE IF NOT EXISTS card_schedule (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('forward', 'backward')),
    stability REAL NOT NULL,
    difficulty REAL NOT NULL,
    due INTEGER NOT NULL,
    last_review INTEGER,
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    state INTEGER NOT NULL DEFAULT 2,
    PRIMARY KEY (card_id, direction)
  );

  CREATE INDEX IF NOT EXISTS idx_reviews_card ON reviews(card_id, direction, ts);
  CREATE INDEX IF NOT EXISTS idx_card_schedule_due ON card_schedule(due);
`);

// Additive Spalten-Migrationen für DBs, die vor diesen Feldern angelegt wurden.
{
  const cols = allRows<{ name: string }>("PRAGMA table_info(cards)").map((c) => c.name);
  if (!cols.includes("type")) db.exec("ALTER TABLE cards ADD COLUMN type TEXT NOT NULL DEFAULT 'basic'");
  if (!cols.includes("data")) db.exec("ALTER TABLE cards ADD COLUMN data TEXT");
}
{
  const cols = allRows<{ name: string }>("PRAGMA table_info(general_config)").map((c) => c.name);
  if (!cols.includes("confirm_unsaved")) {
    db.exec("ALTER TABLE general_config ADD COLUMN confirm_unsaved INTEGER NOT NULL DEFAULT 1");
  }
}

// Beim allerersten Anlegen von sync_state gelten bereits vorhandene Daten als
// "lokal geändert" -- sonst würde der erste Sync sie stillschweigend durch den
// Remote-Stand ersetzen.
{
  const existing = getRow<{ id: number }>("SELECT id FROM sync_state WHERE id = 1");
  if (!existing) {
    const hasData = getRow<{ n: number }>("SELECT COUNT(*) as n FROM projects")!.n > 0;
    db.prepare(
      "INSERT INTO sync_state (id, revision, synced_revision, data_version) VALUES (1, ?, 0, 0)"
    ).run(hasData ? 1 : 0);
  }
  const config = getRow<{ id: number }>("SELECT id FROM sync_config WHERE id = 1");
  if (!config) {
    db.prepare(
      "INSERT INTO sync_config (id, path, device_name, auto_sync, interval_minutes) VALUES (1, 'flashy-data.json', ?, 1, 5)"
    ).run(os.hostname());
  }
  const llm = getRow<{ id: number }>("SELECT id FROM llm_config WHERE id = 1");
  if (!llm) {
    db.prepare(
      "INSERT INTO llm_config (id, provider, base_url, model) VALUES (1, 'openai_compatible', '', '')"
    ).run();
  }
  const general = getRow<{ id: number }>("SELECT id FROM general_config WHERE id = 1");
  if (!general) {
    db.prepare("INSERT INTO general_config (id, theme, lang) VALUES (1, NULL, NULL)").run();
  }
}

// Bestehende Klartext-Geheimnisse (vor Einführung der Verschlüsselung) einmalig
// nachträglich verschlüsseln, ohne dass Nutzer Token/Key erneut eingeben müssen.
{
  const syncRow = getRow<{ token: string | null }>("SELECT token FROM sync_config WHERE id = 1");
  if (syncRow?.token && !isEncrypted(syncRow.token)) {
    db.prepare("UPDATE sync_config SET token = ? WHERE id = 1").run(encryptSecret(syncRow.token));
  }
  const llmRow = getRow<{ api_key: string | null }>("SELECT api_key FROM llm_config WHERE id = 1");
  if (llmRow?.api_key && !isEncrypted(llmRow.api_key)) {
    db.prepare("UPDATE llm_config SET api_key = ? WHERE id = 1").run(encryptSecret(llmRow.api_key));
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

type SqlParam = string | number | null;

function allRows<T>(sql: string, ...params: SqlParam[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

function getRow<T>(sql: string, ...params: SqlParam[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

// ---------- Änderungszähler ----------

/** Erhöht die lokale Revision. Aufzurufen bei jeder schreibenden Datenänderung. */
export function touch(): void {
  db.prepare("UPDATE sync_state SET revision = revision + 1 WHERE id = 1").run();
}

// ---------- Projects ----------

export function listProjects(): Project[] {
  return allRows<Project>("SELECT id, name, created_at as createdAt FROM projects ORDER BY created_at ASC");
}

export function getProject(id: string): Project | undefined {
  return getRow<Project>("SELECT id, name, created_at as createdAt FROM projects WHERE id = ?", id);
}

export function createProject(id: string, name: string): Project {
  const createdAt = nowIso();
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(id, name, createdAt);
  touch();
  return { id, name, createdAt };
}

export function renameProject(id: string, name: string): void {
  db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(name, id);
  touch();
}

export function deleteProject(id: string): void {
  db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  touch();
}

// ---------- Decks ----------

export function listDecksByProject(projectId: string): Deck[] {
  return allRows<Deck>(
    "SELECT id, project_id as projectId, name, created_at as createdAt FROM decks WHERE project_id = ? ORDER BY created_at ASC",
    projectId
  );
}

export function getDeck(id: string): Deck | undefined {
  return getRow<Deck>(
    "SELECT id, project_id as projectId, name, created_at as createdAt FROM decks WHERE id = ?",
    id
  );
}

export function createDeck(id: string, projectId: string, name: string): Deck {
  const createdAt = nowIso();
  db.prepare("INSERT INTO decks (id, project_id, name, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    projectId,
    name,
    createdAt
  );
  touch();
  return { id, projectId, name, createdAt };
}

export function renameDeck(id: string, name: string): void {
  db.prepare("UPDATE decks SET name = ? WHERE id = ?").run(name, id);
  touch();
}

export function deleteDeck(id: string): void {
  db.prepare("DELETE FROM decks WHERE id = ?").run(id);
  touch();
}

// ---------- Cards ----------

interface CardRow {
  id: string;
  deckId: string;
  front: string;
  back: string;
  bidirectional: number;
  type: string;
  data: string | null;
  createdAt: string;
  updatedAt: string;
}

function statsForCard(cardId: string): CardStat[] {
  return allRows<CardStat>(
    "SELECT direction, correct_count as correctCount, incorrect_count as incorrectCount FROM card_stats WHERE card_id = ? ORDER BY direction ASC",
    cardId
  );
}

function rowToCard(row: CardRow): Card {
  let data: CardData | null = null;
  if (row.data) {
    try {
      data = JSON.parse(row.data) as CardData;
    } catch {
      data = null;
    }
  }
  return {
    id: row.id,
    deckId: row.deckId,
    front: row.front,
    back: row.back,
    bidirectional: row.bidirectional === 1,
    type: (row.type as CardType) ?? "basic",
    data,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    stats: statsForCard(row.id),
  };
}

const cardCols = "id, deck_id as deckId, front, back, bidirectional, type, data, created_at as createdAt, updated_at as updatedAt";
const cardSelect = `SELECT ${cardCols} FROM cards`;

export function listCardsByDeck(deckId: string): Card[] {
  const rows = allRows<CardRow>(`${cardSelect} WHERE deck_id = ? ORDER BY created_at ASC`, deckId);
  return rows.map(rowToCard);
}

export function listCardsByProject(projectId: string): Card[] {
  const rows = allRows<CardRow>(
    `SELECT cards.id, cards.deck_id as deckId, cards.front, cards.back, cards.bidirectional,
            cards.type, cards.data, cards.created_at as createdAt, cards.updated_at as updatedAt
     FROM cards JOIN decks ON decks.id = cards.deck_id
     WHERE decks.project_id = ? ORDER BY cards.created_at ASC`,
    projectId
  );
  return rows.map(rowToCard);
}

export function getCard(id: string): Card | undefined {
  const row = getRow<CardRow>(`${cardSelect} WHERE id = ?`, id);
  return row ? rowToCard(row) : undefined;
}

function ensureStatsRows(cardId: string, bidirectional: boolean): void {
  db.prepare(
    "INSERT INTO card_stats (card_id, direction, correct_count, incorrect_count) VALUES (?, 'forward', 0, 0) ON CONFLICT(card_id, direction) DO NOTHING"
  ).run(cardId);
  if (bidirectional) {
    db.prepare(
      "INSERT INTO card_stats (card_id, direction, correct_count, incorrect_count) VALUES (?, 'backward', 0, 0) ON CONFLICT(card_id, direction) DO NOTHING"
    ).run(cardId);
  } else {
    db.prepare("DELETE FROM card_stats WHERE card_id = ? AND direction = 'backward'").run(cardId);
    db.prepare("DELETE FROM card_schedule WHERE card_id = ? AND direction = 'backward'").run(cardId);
  }
}

export interface CardInput {
  front: string;
  back: string;
  bidirectional: boolean;
  type?: CardType;
  data?: CardData | null;
}

/** Nur der Basic-Typ ist bidirektional; alle anderen laufen einseitig. */
function effectiveBidirectional(input: CardInput): boolean {
  const type = input.type ?? "basic";
  return type === "basic" ? input.bidirectional : false;
}

function serializeData(data: CardData | null | undefined): string | null {
  return data && Object.keys(data).length > 0 ? JSON.stringify(data) : null;
}

export function createCard(id: string, deckId: string, input: CardInput): Card {
  const timestamp = nowIso();
  const type = input.type ?? "basic";
  const bidi = effectiveBidirectional(input);
  db.prepare(
    "INSERT INTO cards (id, deck_id, front, back, bidirectional, type, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(id, deckId, input.front, input.back, bidi ? 1 : 0, type, serializeData(input.data), timestamp, timestamp);
  ensureStatsRows(id, bidi);
  touch();
  return getCard(id)!;
}

export function updateCard(id: string, input: CardInput): Card | undefined {
  const type = input.type ?? "basic";
  const bidi = effectiveBidirectional(input);
  db.prepare(
    "UPDATE cards SET front = ?, back = ?, bidirectional = ?, type = ?, data = ?, updated_at = ? WHERE id = ?"
  ).run(input.front, input.back, bidi ? 1 : 0, type, serializeData(input.data), nowIso(), id);
  ensureStatsRows(id, bidi);
  touch();
  return getCard(id);
}

export function deleteCard(id: string): void {
  db.prepare("DELETE FROM cards WHERE id = ?").run(id);
  touch();
}

/**
 * Setzt Lernzähler beim Import (überschreibt vorhandene Werte der Richtung).
 * Danach einmal `seedMissingSchedules()` aufrufen, damit die Items einen
 * FSRS-Start-Zustand bekommen.
 */
export function setCardStatsRows(
  cardId: string,
  rows: { direction: Direction; correctCount: number; incorrectCount: number }[]
): void {
  for (const r of rows) {
    db.prepare(
      `INSERT INTO card_stats (card_id, direction, correct_count, incorrect_count)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(card_id, direction) DO UPDATE SET correct_count = excluded.correct_count, incorrect_count = excluded.incorrect_count`
    ).run(cardId, r.direction, Math.max(0, r.correctCount | 0), Math.max(0, r.incorrectCount | 0));
  }
}

// ---------- Antworten, Historie & FSRS-Planung ----------

/** Optionale Zusatzangaben zu einer Antwort (z.B. von anderen Clients). */
export interface ReviewInput {
  rating: Rating;
  durationMs?: number | null;
  source?: string;
  modality?: string | null;
  givenAnswer?: string | null;
  confusedWith?: string | null;
  variantSeed?: number | null;
  hintsUsed?: number | null;
}

interface ScheduleRow {
  cardId: string;
  direction: Direction;
  stability: number;
  difficulty: number;
  due: number;
  lastReview: number | null;
  reps: number;
  lapses: number;
  state: number;
}

const scheduleCols =
  "card_id as cardId, direction, stability, difficulty, due, last_review as lastReview, reps, lapses, state";

export function getSchedule(cardId: string, direction: Direction): CardSchedule | undefined {
  return getRow<ScheduleRow>(
    `SELECT ${scheduleCols} FROM card_schedule WHERE card_id = ? AND direction = ?`,
    cardId,
    direction
  );
}

export function listSchedulesForCard(cardId: string): CardSchedule[] {
  return allRows<ScheduleRow>(
    `SELECT ${scheduleCols} FROM card_schedule WHERE card_id = ? ORDER BY direction ASC`,
    cardId
  );
}

function writeSchedule(cardId: string, direction: Direction, s: ScheduleState): void {
  db.prepare(
    `INSERT INTO card_schedule (card_id, direction, stability, difficulty, due, last_review, reps, lapses, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(card_id, direction) DO UPDATE SET
       stability = excluded.stability, difficulty = excluded.difficulty, due = excluded.due,
       last_review = excluded.last_review, reps = excluded.reps, lapses = excluded.lapses,
       state = excluded.state`
  ).run(cardId, direction, s.stability, s.difficulty, s.due, s.lastReview, s.reps, s.lapses, s.state);
}

/**
 * Legt für bereits beantwortete Items ohne FSRS-Zustand einen Start-Zustand aus
 * dem alten Level an. Idempotent; nie beantwortete Items bleiben "neu".
 */
export function seedMissingSchedules(now: number = Date.now()): number {
  const rows = allRows<{ cardId: string; direction: Direction; correctCount: number; incorrectCount: number }>(
    `SELECT s.card_id as cardId, s.direction, s.correct_count as correctCount, s.incorrect_count as incorrectCount
     FROM card_stats s
     LEFT JOIN card_schedule c ON c.card_id = s.card_id AND c.direction = s.direction
     WHERE c.card_id IS NULL AND s.correct_count + s.incorrect_count > 0`
  );
  for (const r of rows) {
    const seed = seedFromLevel(r.cardId, r.direction, r.correctCount, r.incorrectCount, now);
    if (seed) writeSchedule(r.cardId, r.direction, seed);
  }
  return rows.length;
}

/**
 * Verbucht eine Antwort: Lernzähler (wie bisher), Eintrag in der Historie und
 * neuer FSRS-Zustand -- alles in einer Transaktion.
 */
export function recordAnswer(
  cardId: string,
  direction: Direction,
  correct: boolean,
  review: ReviewInput = { rating: correct ? 3 : 1 }
): void {
  const now = Date.now();
  const column = correct ? "correct_count" : "incorrect_count";
  db.exec("BEGIN");
  try {
    // Nach einem "Again" bestimmt dieser Fehler den Plan für den Tag: weitere
    // Antworten desselben Tages (Wiederholung in der Sitzung) werden nur
    // protokolliert, sonst ginge die Wiederholung am Folgetag verloren.
    const failedToday = !!getRow<{ one: number }>(
      "SELECT 1 as one FROM reviews WHERE card_id = ? AND direction = ? AND rating = 1 AND ts >= ? LIMIT 1",
      cardId,
      direction,
      startOfDay(now)
    );

    db.prepare(
      `INSERT INTO card_stats (card_id, direction, correct_count, incorrect_count)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(card_id, direction) DO UPDATE SET ${column} = ${column} + 1`
    ).run(cardId, direction, correct ? 1 : 0, correct ? 0 : 1);

    db.prepare(
      `INSERT INTO reviews (id, card_id, direction, rating, duration_ms, source, modality,
         given_answer, confused_with, variant_seed, hints_used, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      cardId,
      direction,
      review.rating,
      review.durationMs ?? null,
      review.source ?? "flashy",
      review.modality ?? null,
      review.givenAnswer ?? null,
      review.confusedWith ?? null,
      review.variantSeed ?? null,
      review.hintsUsed ?? null,
      now
    );

    if (!failedToday) {
      const prev = getSchedule(cardId, direction) ?? null;
      writeSchedule(cardId, direction, applyReview(prev, review.rating as ReviewRating, now));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  touch();
}

/** Beginn des lokalen Kalendertags (ms seit Epoch). */
function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const reviewCols =
  "id, card_id as cardId, direction, rating, duration_ms as durationMs, source, modality, " +
  "given_answer as givenAnswer, confused_with as confusedWith, variant_seed as variantSeed, " +
  "hints_used as hintsUsed, ts";

export function listReviewsForCard(cardId: string): Review[] {
  return allRows<Review>(`SELECT ${reviewCols} FROM reviews WHERE card_id = ? ORDER BY ts ASC`, cardId);
}

export function listAllReviews(): Review[] {
  return allRows<Review>(`SELECT ${reviewCols} FROM reviews ORDER BY ts ASC`);
}

export function listAllCardIds(): string[] {
  return allRows<{ id: string }>("SELECT id FROM cards").map((r) => r.id);
}

/** Fügt eine Antwort mit vorhandener ID ein; bereits bekannte IDs werden ignoriert. */
export function insertReview(r: Review): void {
  db.prepare(
    `INSERT OR IGNORE INTO reviews (id, card_id, direction, rating, duration_ms, source, modality,
       given_answer, confused_with, variant_seed, hints_used, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.id,
    r.cardId,
    r.direction,
    r.rating,
    r.durationMs ?? null,
    r.source ?? "flashy",
    r.modality ?? null,
    r.givenAnswer ?? null,
    r.confusedWith ?? null,
    r.variantSeed ?? null,
    r.hintsUsed ?? null,
    r.ts
  );
}

export function upsertSchedule(s: CardSchedule): void {
  writeSchedule(s.cardId, s.direction, {
    stability: s.stability,
    difficulty: s.difficulty,
    due: s.due,
    lastReview: s.lastReview ?? null,
    reps: s.reps ?? 0,
    lapses: s.lapses ?? 0,
    state: s.state ?? 2,
  });
}

export function listAllSchedules(): CardSchedule[] {
  return allRows<ScheduleRow>(`SELECT ${scheduleCols} FROM card_schedule ORDER BY card_id, direction`);
}

/**
 * Fällige Items eines Projekts (due <= jetzt, überfälligste zuerst) plus ein
 * Budget an neuen Items (ohne FSRS-Zustand, älteste Karten zuerst).
 */
export function listDueItems(projectId: string, limit: number, newLimit: number, now: number = Date.now()): DueResponse {
  const dueRows = allRows<ScheduleRow>(
    `SELECT cs.card_id as cardId, cs.direction, cs.stability, cs.difficulty, cs.due,
            cs.last_review as lastReview, cs.reps, cs.lapses, cs.state
     FROM card_schedule cs
     JOIN card_stats st ON st.card_id = cs.card_id AND st.direction = cs.direction
     JOIN cards ON cards.id = cs.card_id
     JOIN decks ON decks.id = cards.deck_id
     WHERE decks.project_id = ? AND cs.due <= ?
     ORDER BY cs.due ASC`,
    projectId,
    now
  );
  const newRows = allRows<{ cardId: string; direction: Direction }>(
    `SELECT st.card_id as cardId, st.direction
     FROM card_stats st
     JOIN cards ON cards.id = st.card_id
     JOIN decks ON decks.id = cards.deck_id
     LEFT JOIN card_schedule cs ON cs.card_id = st.card_id AND cs.direction = st.direction
     WHERE decks.project_id = ? AND cs.card_id IS NULL
     ORDER BY cards.created_at ASC, st.direction ASC`,
    projectId
  );

  const cardCache = new Map<string, Card>();
  const cardFor = (id: string): Card => {
    let card = cardCache.get(id);
    if (!card) {
      card = getCard(id)!;
      cardCache.set(id, card);
    }
    return card;
  };

  const due: DueItem[] = dueRows.slice(0, limit).map((s) => ({
    card: cardFor(s.cardId),
    direction: s.direction,
    schedule: s,
    overdueMs: Math.max(0, now - s.due),
  }));
  const fresh: DueItem[] = newRows.slice(0, newLimit).map((r) => ({
    card: cardFor(r.cardId),
    direction: r.direction,
    schedule: null,
    overdueMs: 0,
  }));
  return { now, due, new: fresh, counts: { due: dueRows.length, new: newRows.length } };
}

/**
 * FSRS-Zustand aller geplanten Items eines Projekts (optional nur eines Stapels),
 * auch der nicht fälligen. Ein einziger Query, sortiert nach Stapel und Karte.
 */
export function listProjectSchedules(
  projectId: string,
  deckId: string | null = null,
  now: number = Date.now()
): ProjectSchedulesResponse {
  const schedules = allRows<ProjectSchedule>(
    `SELECT cs.card_id as cardId, cards.deck_id as deckId, cs.direction, cs.stability, cs.difficulty,
            cs.due, cs.last_review as lastReview, cs.reps, cs.lapses, cs.state
     FROM card_schedule cs
     JOIN card_stats st ON st.card_id = cs.card_id AND st.direction = cs.direction
     JOIN cards ON cards.id = cs.card_id
     JOIN decks ON decks.id = cards.deck_id
     WHERE decks.project_id = ? AND (? IS NULL OR decks.id = ?)
     ORDER BY decks.created_at ASC, cards.created_at ASC, cs.card_id ASC, cs.direction ASC`,
    projectId,
    deckId,
    deckId
  );
  return { now, schedules };
}

// ---------- Mastery ----------

const MASTERY_CAP = 5;

function levelOf(stat: CardStat): number {
  return Math.max(0, stat.correctCount - stat.incorrectCount);
}

function summarize(items: CardStat[]): MasterySummary {
  const buckets: MasteryBuckets = { new: 0, learning: 0, known: 0, mastered: 0 };
  if (items.length === 0) {
    return { itemCount: 0, masteryPercent: 0, masteryLabel: "empty", buckets };
  }
  let total = 0;
  for (const stat of items) {
    const level = levelOf(stat);
    total += Math.min(level, MASTERY_CAP) / MASTERY_CAP;
    if (level === 0) buckets.new += 1;
    else if (level <= 2) buckets.learning += 1;
    else if (level <= 4) buckets.known += 1;
    else buckets.mastered += 1;
  }
  const masteryPercent = Math.round((total / items.length) * 100);
  let masteryLabel: MasteryLevel;
  if (masteryPercent < 20) masteryLabel = "weak";
  else if (masteryPercent < 50) masteryLabel = "moderate";
  else if (masteryPercent < 80) masteryLabel = "good";
  else masteryLabel = "excellent";
  return { itemCount: items.length, masteryPercent, masteryLabel, buckets };
}

export function computeDeckStats(deckId: string): DeckStats {
  const items = listCardsByDeck(deckId).flatMap((card) => card.stats);
  return { deckId, ...summarize(items) };
}

export function computeProjectStats(projectId: string): ProjectStats {
  const decks = listDecksByProject(projectId);
  const cards = listCardsByProject(projectId);
  const items = cards.flatMap((card) => card.stats);
  return {
    projectId,
    deckCount: decks.length,
    cardCount: cards.length,
    ...summarize(items),
  };
}

// ---------- Sync-Konfiguration ----------

export interface SyncConfigRow {
  owner: string | null;
  repo: string | null;
  branch: string | null;
  path: string;
  token: string | null;
  githubLogin: string | null;
  deviceName: string | null;
  autoSync: number;
  intervalMinutes: number;
}

export function getSyncConfig(): SyncConfigRow {
  const row = getRow<SyncConfigRow>(
    `SELECT owner, repo, branch, path, token, github_login as githubLogin,
            device_name as deviceName, auto_sync as autoSync, interval_minutes as intervalMinutes
     FROM sync_config WHERE id = 1`
  )!;
  row.token = decryptSecret(row.token);
  return row;
}

export function setSyncToken(token: string | null, githubLogin: string | null): void {
  db.prepare("UPDATE sync_config SET token = ?, github_login = ? WHERE id = 1").run(
    encryptSecret(token),
    githubLogin
  );
}

export function setSyncTarget(opts: {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  deviceName: string;
  autoSync: boolean;
  intervalMinutes: number;
}): void {
  db.prepare(
    `UPDATE sync_config SET owner = ?, repo = ?, branch = ?, path = ?, device_name = ?,
            auto_sync = ?, interval_minutes = ? WHERE id = 1`
  ).run(
    opts.owner,
    opts.repo,
    opts.branch,
    opts.path,
    opts.deviceName,
    opts.autoSync ? 1 : 0,
    opts.intervalMinutes
  );
}

/** Löst die Verknüpfung: Token, Ziel-Repo und Sync-Zustand werden verworfen. */
export function clearSyncConfig(): void {
  db.prepare(
    `UPDATE sync_config SET owner = NULL, repo = NULL, branch = NULL, token = NULL,
            github_login = NULL, path = 'flashy-data.json' WHERE id = 1`
  ).run();
  db.prepare(
    `UPDATE sync_state SET synced_revision = 0, remote_sha = NULL, last_synced_at = NULL,
            last_error = NULL, pending_conflict = NULL WHERE id = 1`
  ).run();
}

// ---------- Sync-Zustand ----------

export interface SyncStateRow {
  revision: number;
  syncedRevision: number;
  dataVersion: number;
  remoteSha: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  pendingConflict: string | null;
}

export function getSyncState(): SyncStateRow {
  return getRow<SyncStateRow>(
    `SELECT revision, synced_revision as syncedRevision, data_version as dataVersion,
            remote_sha as remoteSha, last_synced_at as lastSyncedAt,
            last_error as lastError, pending_conflict as pendingConflict
     FROM sync_state WHERE id = 1`
  )!;
}

/** Markiert den übergebenen Revisionsstand als erfolgreich synchronisiert. */
export function markSynced(revision: number, remoteSha: string): void {
  db.prepare(
    `UPDATE sync_state SET synced_revision = ?, remote_sha = ?, last_synced_at = ?,
            last_error = NULL, pending_conflict = NULL WHERE id = 1`
  ).run(revision, remoteSha, nowIso());
}

export function setSyncError(message: string | null): void {
  db.prepare("UPDATE sync_state SET last_error = ? WHERE id = 1").run(message);
}

export function setPendingConflict(payload: string | null): void {
  db.prepare("UPDATE sync_state SET pending_conflict = ? WHERE id = 1").run(payload);
}

/** Nach dem Übernehmen von Remote-Daten: Clients müssen neu laden. */
export function bumpDataVersion(): void {
  db.prepare("UPDATE sync_state SET data_version = data_version + 1 WHERE id = 1").run();
}

export function defaultDeviceName(): string {
  return os.hostname();
}

// ---------- LLM-Konfiguration ----------

export interface LlmConfigRow {
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string | null;
  model: string;
}

export function getLlmConfig(): LlmConfigRow {
  const row = getRow<LlmConfigRow>(
    "SELECT provider, base_url as baseUrl, api_key as apiKey, model FROM llm_config WHERE id = 1"
  )!;
  row.apiKey = decryptSecret(row.apiKey);
  return row;
}

export function setLlmConfig(opts: { provider: LlmProvider; baseUrl: string; model: string }): void {
  db.prepare("UPDATE llm_config SET provider = ?, base_url = ?, model = ? WHERE id = 1").run(
    opts.provider,
    opts.baseUrl,
    opts.model
  );
}

export function setLlmKey(key: string | null): void {
  db.prepare("UPDATE llm_config SET api_key = ? WHERE id = 1").run(encryptSecret(key));
}

export function clearLlmConfig(): void {
  db.prepare(
    "UPDATE llm_config SET provider = 'openai_compatible', base_url = '', api_key = NULL, model = '' WHERE id = 1"
  ).run();
}

// ---------- Allgemeine Einstellungen ----------

export interface GeneralConfigRow {
  theme: string | null;
  lang: string | null;
  confirmUnsaved: number;
}

export function getGeneralConfig(): GeneralConfigRow {
  return getRow<GeneralConfigRow>(
    "SELECT theme, lang, confirm_unsaved as confirmUnsaved FROM general_config WHERE id = 1"
  )!;
}

/** Setzt nur die übergebenen Felder -- jede Einstellung wird unabhängig gespeichert. */
export function setGeneralConfig(patch: { theme?: string; lang?: string; confirmUnsaved?: boolean }): GeneralConfigRow {
  if ("theme" in patch) db.prepare("UPDATE general_config SET theme = ? WHERE id = 1").run(patch.theme!);
  if ("lang" in patch) db.prepare("UPDATE general_config SET lang = ? WHERE id = 1").run(patch.lang!);
  if ("confirmUnsaved" in patch) {
    db.prepare("UPDATE general_config SET confirm_unsaved = ? WHERE id = 1").run(patch.confirmUnsaved! ? 1 : 0);
  }
  return getGeneralConfig();
}

// ---------- Prüfungen ----------

/** Statuswerte, die in die synchronisierte Historie gehören. */
export function isSyncableExamStatus(status: ExamStatus): boolean {
  return status === "graded";
}

interface ExamRow {
  id: string;
  projectId: string;
  deckId: string | null;
  title: string;
  status: string;
  config: string;
  paper: string | null;
  answers: string | null;
  result: string | null;
  boundDevice: string | null;
  startedAt: string | null;
  durationSeconds: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function rowToExam(row: ExamRow): Exam {
  return {
    id: row.id,
    projectId: row.projectId,
    deckId: row.deckId,
    title: row.title,
    status: row.status as ExamStatus,
    config: parseJson<ExamConfig>(row.config) ?? ({} as ExamConfig),
    paper: parseJson<ExamPaper>(row.paper),
    answers: parseJson<Record<string, string>>(row.answers),
    result: parseJson<ExamResult>(row.result),
    boundDevice: row.boundDevice,
    startedAt: row.startedAt,
    durationSeconds: row.durationSeconds,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const examCols =
  "id, project_id as projectId, deck_id as deckId, title, status, config, paper, answers, result, " +
  "bound_device as boundDevice, started_at as startedAt, duration_seconds as durationSeconds, " +
  "error, created_at as createdAt, updated_at as updatedAt";

export function listExamsByProject(projectId: string): Exam[] {
  return allRows<ExamRow>(
    `SELECT ${examCols} FROM exams WHERE project_id = ? ORDER BY created_at DESC`,
    projectId
  ).map(rowToExam);
}

export function listExamsByDeck(deckId: string): Exam[] {
  return allRows<ExamRow>(
    `SELECT ${examCols} FROM exams WHERE deck_id = ? ORDER BY created_at DESC`,
    deckId
  ).map(rowToExam);
}

export function getExam(id: string): Exam | undefined {
  const row = getRow<ExamRow>(`SELECT ${examCols} FROM exams WHERE id = ?`, id);
  return row ? rowToExam(row) : undefined;
}

export interface ExamCreateInput {
  id: string;
  projectId: string;
  deckId: string | null;
  title: string;
  status: ExamStatus;
  config: ExamConfig;
  durationSeconds: number;
}

export function createExam(input: ExamCreateInput): Exam {
  const now = nowIso();
  db.prepare(
    `INSERT INTO exams (id, project_id, deck_id, title, status, config, duration_seconds, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.projectId,
    input.deckId,
    input.title,
    input.status,
    JSON.stringify(input.config),
    input.durationSeconds,
    now,
    now
  );
  // Kein touch(): eine frisch erstellte Prüfung ist noch nicht synchronisierbar.
  return getExam(input.id)!;
}

/**
 * Aktualisiert einzelne Felder einer Prüfung; nur übergebene Felder werden gesetzt.
 * `opts.sync` erhöht die Sync-Revision -- nur setzen, wenn sich synchronisierbare
 * (bewertete) Daten ändern; Fortschritt einer laufenden Prüfung bleibt lokal.
 */
export function updateExam(
  id: string,
  patch: Partial<{
    status: ExamStatus;
    paper: ExamPaper | null;
    answers: Record<string, string> | null;
    result: ExamResult | null;
    boundDevice: string | null;
    startedAt: string | null;
    error: string | null;
  }>,
  opts: { sync?: boolean } = {}
): Exam | undefined {
  const sets: string[] = [];
  const params: SqlParam[] = [];
  const push = (col: string, value: SqlParam) => {
    sets.push(`${col} = ?`);
    params.push(value);
  };
  if ("status" in patch) push("status", patch.status!);
  if ("paper" in patch) push("paper", patch.paper ? JSON.stringify(patch.paper) : null);
  if ("answers" in patch) push("answers", patch.answers ? JSON.stringify(patch.answers) : null);
  if ("result" in patch) push("result", patch.result ? JSON.stringify(patch.result) : null);
  if ("boundDevice" in patch) push("bound_device", patch.boundDevice ?? null);
  if ("startedAt" in patch) push("started_at", patch.startedAt ?? null);
  if ("error" in patch) push("error", patch.error ?? null);
  if (sets.length === 0) return getExam(id);
  push("updated_at", nowIso());
  params.push(id);
  db.prepare(`UPDATE exams SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  if (opts.sync) touch();
  return getExam(id);
}

export function deleteExam(id: string): void {
  db.prepare("DELETE FROM exams WHERE id = ?").run(id);
  touch();
}

/** Alle Prüfungen (für den Sync-Snapshot). */
export function listAllExams(): Exam[] {
  return allRows<ExamRow>(`SELECT ${examCols} FROM exams ORDER BY created_at ASC`).map(rowToExam);
}

/** Beim Serverstart: hängen gebliebene Generierung/Bewertung auffangen. */
export function failInterruptedExams(): void {
  // Generierung ist nicht wiederaufnehmbar -> Fehler.
  db.prepare(
    "UPDATE exams SET status = 'error', error = ?, updated_at = ? WHERE status = 'generating'"
  ).run("Erstellung unterbrochen (Serverneustart)", nowIso());
  // Bewertung kann erneut angestoßen werden -> zurück auf abgegeben.
  db.prepare(
    "UPDATE exams SET status = 'submitted', error = ?, updated_at = ? WHERE status = 'grading'"
  ).run("Bewertung unterbrochen (Serverneustart)", nowIso());
}

// ---------- Medien (inhaltsadressiert) ----------

export interface MediaRow {
  hash: string;
  ext: string;
  mime: string;
  size: number;
}

export interface MediaMeta extends MediaRow {
  /** Kanonische, hostfreie Referenz, wie sie im Kartentext steht. */
  ref: string;
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "weba",
  "audio/x-m4a": "m4a",
};

const EXT_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime])
);

export function extForMime(mime: string, fallbackName?: string): string {
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  const dot = fallbackName?.lastIndexOf(".") ?? -1;
  if (fallbackName && dot >= 0) return fallbackName.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
  return "bin";
}

export function mimeForExt(ext: string): string {
  return EXT_MIME[ext] ?? "application/octet-stream";
}

export function mediaRef(hash: string, ext: string): string {
  return `media/${hash}.${ext}`;
}

export function mediaFilePath(hash: string, ext: string): string {
  return path.join(mediaDir, `${hash}.${ext}`);
}

export function getMedia(hash: string): MediaRow | undefined {
  return getRow<MediaRow>("SELECT hash, ext, mime, size FROM media WHERE hash = ?", hash);
}

export function listMediaHashes(): Set<string> {
  const rows = allRows<{ hash: string }>("SELECT hash FROM media");
  return new Set(rows.map((r) => r.hash));
}

/** Legt Bytes inhaltsadressiert ab (idempotent, dedupliziert über den sha-256). */
export function saveMedia(bytes: Buffer, mime: string, ext: string): MediaMeta {
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  const cleanExt = ext.toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
  const existing = getMedia(hash);
  if (!existing) {
    fs.writeFileSync(mediaFilePath(hash, cleanExt), bytes);
    db.prepare("INSERT INTO media (hash, ext, mime, size, created_at) VALUES (?, ?, ?, ?, ?)").run(
      hash,
      cleanExt,
      mime,
      bytes.length,
      nowIso()
    );
    return { hash, ext: cleanExt, mime, size: bytes.length, ref: mediaRef(hash, cleanExt) };
  }
  return { ...existing, ref: mediaRef(existing.hash, existing.ext) };
}

/** Für den Sync-Pull: Bytes zu einer bekannten Referenz `media/<hash>.<ext>` ablegen. */
export function saveMediaFromRef(ref: string, bytes: Buffer): void {
  const parsed = parseMediaRef(ref);
  if (!parsed) return;
  const { hash, ext } = parsed;
  if (getMedia(hash)) return;
  fs.writeFileSync(mediaFilePath(hash, ext), bytes);
  db.prepare("INSERT INTO media (hash, ext, mime, size, created_at) VALUES (?, ?, ?, ?, ?)").run(
    hash,
    ext,
    mimeForExt(ext),
    bytes.length,
    nowIso()
  );
}

export function parseMediaRef(ref: string): { hash: string; ext: string } | null {
  const m = ref.match(/^media\/([a-f0-9]{64})\.([a-z0-9]+)$/i);
  return m ? { hash: m[1].toLowerCase(), ext: m[2].toLowerCase() } : null;
}

const MEDIA_REF_RE = /media\/[a-f0-9]{64}\.[a-z0-9]+/gi;

/** Sammelt alle in Karten referenzierten Medien-Referenzen. */
export function referencedMediaRefs(): Set<string> {
  const refs = new Set<string>();
  const rows = allRows<{ front: string; back: string; data: string | null }>(
    "SELECT front, back, data FROM cards"
  );
  for (const row of rows) {
    const haystack = `${row.front}\n${row.back}\n${row.data ?? ""}`;
    for (const match of haystack.matchAll(MEDIA_REF_RE)) refs.add(match[0].toLowerCase());
  }
  return refs;
}

const DATA_URI_RE = /data:(image|audio)\/([\w.+-]+);base64,([A-Za-z0-9+/=]+)/g;

/** Ersetzt in einem Text eingebettete data-URIs durch Medien-Referenzen. */
function embeddedToRefs(text: string): { text: string; changed: boolean } {
  let changed = false;
  const out = text.replace(DATA_URI_RE, (_all, kind: string, subtype: string, b64: string) => {
    const bytes = Buffer.from(b64, "base64");
    const mime = `${kind}/${subtype}`;
    const meta = saveMedia(bytes, mime, extForMime(mime));
    changed = true;
    return meta.ref;
  });
  return { text: out, changed };
}

/**
 * Einmalige Migration: wandelt eingebettete Bilder/Audio (data-URI) in
 * inhaltsadressierte Medien-Dateien um und ersetzt die Referenzen. Idempotent
 * (findet keine data-URIs mehr, sobald erledigt).
 */
export function migrateEmbeddedMedia(): void {
  const rows = allRows<{ id: string; front: string; back: string; data: string | null }>(
    "SELECT id, front, back, data FROM cards"
  );
  let migrated = 0;
  const update = db.prepare("UPDATE cards SET front = ?, back = ?, data = ? WHERE id = ?");
  for (const row of rows) {
    if (!row.front.includes("data:") && !row.back.includes("data:") && !(row.data ?? "").includes("data:")) {
      continue;
    }
    const front = embeddedToRefs(row.front);
    const back = embeddedToRefs(row.back);
    const data = row.data ? embeddedToRefs(row.data) : { text: null as string | null, changed: false };
    if (front.changed || back.changed || data.changed) {
      update.run(front.text, back.text, data.text, row.id);
      migrated++;
    }
  }
  if (migrated > 0) {
    touch();
    console.log(`Flashy: ${migrated} Karte(n) mit eingebetteten Medien migriert.`);
  }
}

// Bereits beantwortete Items (vor FSRS) einmalig mit einem Start-Zustand versehen.
// Am Dateiende, damit alle Hilfsfunktionen initialisiert sind.
seedMissingSchedules();

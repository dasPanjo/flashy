import crypto from "node:crypto";
import { type Card as FsrsCard, createEmptyCard, fsrs, generatorParameters, type Grade, State } from "ts-fsrs";

/** 1 Again, 2 Hard, 3 Good, 4 Easy -- identisch mit den FSRS-/Anki-Stufen. */
export type ReviewRating = 1 | 2 | 3 | 4;

/** Persistierter FSRS-Zustand einer Lernrichtung (Zeitpunkte in ms seit Epoch). */
export interface ScheduleState {
  stability: number;
  difficulty: number;
  due: number;
  lastReview: number | null;
  reps: number;
  lapses: number;
  state: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Kurzzeit-Lernschritte aus: Wiederholungen innerhalb einer Sitzung übernimmt
// weiterhin die Lernwarteschlange des Clients, FSRS plant nur über Tage.
const scheduler = fsrs(generatorParameters({ enable_short_term: false, enable_fuzz: true }));

function toFsrsCard(s: ScheduleState): FsrsCard {
  // Aus dem alten Level übernommene Zustände haben kein echtes Wiederholungsdatum;
  // dann gilt "vor einer Stabilität fällig geworden" als Näherung.
  const lastReview = s.lastReview ?? s.due - s.stability * DAY_MS;
  return {
    due: new Date(s.due),
    stability: s.stability,
    difficulty: s.difficulty,
    elapsed_days: 0, // veraltet in ts-fsrs, wird aus last_review berechnet
    scheduled_days: Math.max(0, Math.round((s.due - lastReview) / DAY_MS)),
    learning_steps: 0,
    reps: s.reps,
    lapses: s.lapses,
    state: s.state as State,
    last_review: new Date(lastReview),
  };
}

/** Berechnet den neuen Zustand nach einer Antwort; `prev` null = Karte ist neu. */
export function applyReview(prev: ScheduleState | null, rating: ReviewRating, now: number): ScheduleState {
  const input = prev ? toFsrsCard(prev) : createEmptyCard(new Date(now));
  const { card } = scheduler.next(input, new Date(now), rating as Grade);
  return {
    stability: card.stability,
    difficulty: card.difficulty,
    due: card.due.getTime(),
    lastReview: now,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
  };
}

/** Grobe Anfangsstabilität (Tage) je altem Level = max(0, richtig − falsch). */
function seedStability(level: number): number {
  const table = [0.5, 1, 3, 7, 15, 30];
  if (level < table.length) return table[level];
  return Math.min(365, 30 * 1.5 ** (level - 5));
}

/**
 * Start-Zustand für Items, die schon vor FSRS beantwortet wurden. Die Fälligkeit
 * wird deterministisch (aus der ID) über die Stabilität verteilt, damit nicht
 * alle Altkarten am selben Tag fällig werden und Geräte dasselbe errechnen.
 */
export function seedFromLevel(
  cardId: string,
  direction: string,
  correctCount: number,
  incorrectCount: number,
  now: number
): ScheduleState | null {
  // Nie beantwortete Items bleiben "neu"; Level 0 mit Fehlversuchen startet
  // mit niedriger Stabilität und erhöhter Schwierigkeit.
  if (correctCount + incorrectCount === 0) return null;
  const level = Math.max(0, correctCount - incorrectCount);
  const stability = seedStability(level);
  const hash = crypto.createHash("sha1").update(`${cardId}:${direction}`).digest();
  const fraction = hash.readUInt32BE(0) / 0x1_0000_0000;
  return {
    stability,
    difficulty: level === 0 ? 7 : 5,
    due: now + Math.round(fraction * stability * DAY_MS),
    lastReview: null,
    reps: correctCount + incorrectCount,
    lapses: incorrectCount,
    state: State.Review,
  };
}

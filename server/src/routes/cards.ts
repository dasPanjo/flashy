import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import * as db from "../db";
import type { CardData, CardType, ChoiceOption, Direction, Rating } from "../types";

export const cardsRouter = Router();

// Nested under /api/decks/:deckId/cards
export const deckCardsRouter = Router({ mergeParams: true });

type DeckParams = Request<{ deckId: string }>;

const CARD_TYPES: CardType[] = ["basic", "type_answer", "choice", "truefalse", "cloze"];

/** Validiert den Request-Body und baut eine typgerechte CardInput. Wirft bei Fehlern. */
function parseCardInput(body: unknown): db.CardInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const front = String(b.front ?? "").trim();
  const back = String(b.back ?? "").trim();
  const type: CardType = CARD_TYPES.includes(b.type as CardType) ? (b.type as CardType) : "basic";

  if (!front) throw new Error("Die Frage/Vorderseite ist erforderlich");

  const data: CardData = {};
  if (type === "basic" || type === "type_answer") {
    if (!back) throw new Error("Die Antwort/Rückseite ist erforderlich");
  }
  if (type === "type_answer") {
    const answers = Array.isArray(b.data && (b.data as CardData).answers)
      ? ((b.data as CardData).answers as string[]).map((a) => String(a).trim()).filter(Boolean)
      : [];
    if (answers.length) data.answers = answers;
  }
  if (type === "choice") {
    const rawOptions = ((b.data as CardData | undefined)?.options ?? []) as ChoiceOption[];
    const options = rawOptions
      .map((o) => ({ text: String(o.text ?? "").trim(), correct: Boolean(o.correct) }))
      .filter((o) => o.text);
    if (options.length < 2) throw new Error("Multiple Choice braucht mindestens zwei Optionen");
    if (!options.some((o) => o.correct)) throw new Error("Mindestens eine Option muss richtig sein");
    data.options = options;
    data.multi = Boolean((b.data as CardData | undefined)?.multi);
  }
  if (type === "truefalse") {
    data.answer = Boolean((b.data as CardData | undefined)?.answer);
  }
  if (type === "cloze") {
    if (!/\{\{c\d+::/.test(front)) throw new Error("Cloze braucht mindestens eine Lücke {{c1::…}}");
  }

  return { front, back, bidirectional: Boolean(b.bidirectional ?? true), type, data };
}

deckCardsRouter.get("/", (req: DeckParams, res) => {
  res.json(db.listCardsByDeck(req.params.deckId));
});

deckCardsRouter.post("/", (req: DeckParams, res) => {
  const deck = db.getDeck(req.params.deckId);
  if (!deck) {
    res.status(404).json({ error: "Stapel nicht gefunden" });
    return;
  }
  let input: db.CardInput;
  try {
    input = parseCardInput(req.body);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Ungültige Karte" });
    return;
  }
  res.status(201).json(db.createCard(randomUUID(), deck.id, input));
});

// Standalone /api/cards/:id
cardsRouter.put("/:id", (req, res) => {
  const existing = db.getCard(req.params.id);
  if (!existing) {
    res.status(404).json({ error: "Karte nicht gefunden" });
    return;
  }
  let input: db.CardInput;
  try {
    input = parseCardInput(req.body);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Ungültige Karte" });
    return;
  }
  res.json(db.updateCard(existing.id, input));
});

cardsRouter.delete("/:id", (req, res) => {
  db.deleteCard(req.params.id);
  res.status(204).end();
});

cardsRouter.post("/:id/answer", (req, res) => {
  const card = db.getCard(req.params.id);
  if (!card) {
    res.status(404).json({ error: "Karte nicht gefunden" });
    return;
  }
  const direction = req.body?.direction as Direction;
  if (direction !== "forward" && direction !== "backward") {
    res.status(400).json({ error: "Ungültige Richtung" });
    return;
  }
  let review: db.ReviewInput;
  try {
    review = parseReviewInput(req.body);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Ungültige Antwort" });
    return;
  }
  // Ohne `correct` gilt ab Hard (2) als gewusst.
  const correct = req.body?.correct === undefined ? review.rating >= 2 : Boolean(req.body.correct);
  if (correct !== review.rating >= 2) {
    res.status(400).json({ error: "correct und rating widersprechen sich" });
    return;
  }
  db.recordAnswer(card.id, direction, correct, review);
  const updated = db.getCard(card.id)!;
  res.json({ ...updated, schedule: db.getSchedule(card.id, direction) ?? null });
});

cardsRouter.get("/:id/reviews", (req, res) => {
  const card = db.getCard(req.params.id);
  if (!card) {
    res.status(404).json({ error: "Karte nicht gefunden" });
    return;
  }
  res.json({ reviews: db.listReviewsForCard(card.id), schedules: db.listSchedulesForCard(card.id) });
});

const SOURCE_PATTERN = /^(flashy|game:[A-Za-z0-9._-]{1,48})$/;

function optionalInt(value: unknown, name: string, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Ungültiger Wert für ${name}`);
  return n;
}

function optionalText(value: unknown, name: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`Ungültiger Wert für ${name}`);
  return value.slice(0, maxLength);
}

/**
 * Liest die optionalen Antwort-Felder. Fehlt `rating`, wird es aus `correct`
 * abgeleitet (richtig -> 3 Good, falsch -> 1 Again), damit alte Clients
 * unverändert funktionieren.
 */
function parseReviewInput(body: unknown): db.ReviewInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const rating =
    b.rating === undefined || b.rating === null
      ? b.correct
        ? 3
        : 1
      : optionalInt(b.rating, "rating", 1, 4)!;
  const source = b.source === undefined || b.source === null ? "flashy" : String(b.source);
  if (!SOURCE_PATTERN.test(source)) throw new Error("Ungültige Quelle (erlaubt: flashy, game:<name>)");
  return {
    rating: rating as Rating,
    durationMs: optionalInt(b.duration_ms, "duration_ms", 0, 24 * 60 * 60 * 1000),
    source,
    modality: optionalText(b.modality, "modality", 64),
    givenAnswer: optionalText(b.given_answer, "given_answer", 2000),
    confusedWith: optionalText(b.confused_with, "confused_with", 64),
    variantSeed: optionalInt(b.variant_seed, "variant_seed", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    hintsUsed: optionalInt(b.hints_used, "hints_used", 0, 1000),
  };
}

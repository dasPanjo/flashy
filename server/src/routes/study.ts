import { Router, type Request } from "express";
import * as db from "../db";

export const deckStatsRouter = Router({ mergeParams: true });

deckStatsRouter.get("/", (req: Request<{ deckId: string }>, res) => {
  const deck = db.getDeck(req.params.deckId);
  if (!deck) {
    res.status(404).json({ error: "Stapel nicht gefunden" });
    return;
  }
  res.json(db.computeDeckStats(deck.id));
});

export const projectStatsRouter = Router({ mergeParams: true });

projectStatsRouter.get("/", (req: Request<{ projectId: string }>, res) => {
  const project = db.getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Projekt nicht gefunden" });
    return;
  }
  res.json(db.computeProjectStats(project.id));
});

export const projectStudyRouter = Router({ mergeParams: true });

projectStudyRouter.get("/", (req: Request<{ projectId: string }>, res) => {
  const project = db.getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Projekt nicht gefunden" });
    return;
  }
  res.json(db.listCardsByProject(project.id));
});

export const projectDueRouter = Router({ mergeParams: true });

function clampInt(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/** GET /api/projects/:projectId/due?limit=100&newLimit=20 */
projectDueRouter.get("/", (req: Request<{ projectId: string }>, res) => {
  const project = db.getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Projekt nicht gefunden" });
    return;
  }
  const limit = clampInt(req.query.limit, 100, 1000);
  const newLimit = clampInt(req.query.newLimit, 20, 1000);
  res.json(db.listDueItems(project.id, limit, newLimit));
});

export const projectSchedulesRouter = Router({ mergeParams: true });

/** GET /api/projects/:projectId/schedules?deckId= -- FSRS-Zustand aller geplanten Items, nur lesend. */
projectSchedulesRouter.get("/", (req: Request<{ projectId: string }>, res) => {
  const project = db.getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Projekt nicht gefunden" });
    return;
  }
  let deckId: string | null = null;
  if (req.query.deckId !== undefined) {
    const deck = typeof req.query.deckId === "string" ? db.getDeck(req.query.deckId) : undefined;
    if (!deck || deck.projectId !== project.id) {
      res.status(404).json({ error: "Stapel nicht gefunden" });
      return;
    }
    deckId = deck.id;
  }
  res.json(db.listProjectSchedules(project.id, deckId));
});

import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import StudyCard from "../components/study/StudyCard";
import { useLocale } from "../i18n";
import { cardToStudyItems, DueQueue, dueItemToStudyItem, StudyQueue, type StudyItem } from "../lib/studyQueue";
import type { Card } from "../types";

interface Props {
  /** "due": nur heute fällige Items plus ein Budget neuer (FSRS). */
  mode: "deck" | "project" | "due";
}

export default function StudyPage({ mode }: Props) {
  const { t } = useLocale();
  const { deckId, projectId } = useParams<{ deckId: string; projectId: string }>();
  const backTo = mode === "deck" ? `/decks/${deckId}` : `/projects/${projectId}`;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState<StudyQueue | DueQueue | null>(null);
  const [current, setCurrent] = useState<StudyItem | null>(null);
  const [answered, setAnswered] = useState(0);
  const [correctCount, setCorrectCount] = useState(0);

  useEffect(() => {
    async function load() {
      setLoading(true);
      try {
        if (mode === "due" && projectId) {
          const res = await api.dueItems(projectId);
          const items = [...res.due, ...res.new]
            .map(dueItemToStudyItem)
            .filter((item): item is StudyItem => item !== null);
          const q = new DueQueue(items);
          setQueue(q);
          setCurrent(q.next());
          return;
        }
        let cards: Card[];
        if (mode === "deck" && deckId) {
          cards = await api.listCards(deckId);
        } else if (mode === "project" && projectId) {
          cards = await api.studyProjectCards(projectId);
        } else {
          cards = [];
        }
        const items = cards.flatMap(cardToStudyItems);
        const q = new StudyQueue(items);
        setQueue(q);
        setCurrent(q.next());
      } catch (err) {
        setError(err instanceof Error ? err.message : t("error.load"));
      } finally {
        setLoading(false);
      }
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, deckId, projectId]);

  async function handleAnswer(correct: boolean) {
    if (!current || !queue) return;
    try {
      await api.answerCard(current.cardId, current.direction, correct);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("error.save"));
    }
    queue.updateItem(current.cardId, current.direction, correct);
    setAnswered((n) => n + 1);
    if (correct) setCorrectCount((n) => n + 1);
    setCurrent(queue.next());
  }

  const accuracy = useMemo(
    () => (answered === 0 ? 0 : Math.round((correctCount / answered) * 100)),
    [answered, correctCount]
  );

  if (loading) return <p>{t("common.loading")}</p>;

  return (
    <div>
      <div className="breadcrumb">
        <Link to={backTo}>{t("common.back")}</Link>
      </div>
      {error && <div className="error-banner">{error}</div>}

      {mode === "due" && queue && queue.size === 0 ? (
        <div className="empty-state">
          {answered === 0
            ? t("study.dueNone")
            : t("study.dueDone", { count: answered, percent: accuracy })}
        </div>
      ) : !queue || queue.size === 0 ? (
        <div className="empty-state">{t("study.noCards")}</div>
      ) : (
        <>
          <div className="study-header">
            <span>
              {mode === "due"
                ? t("study.dueRemaining", { count: queue.size })
                : t("study.itemsInRotation", { count: queue.size })}
            </span>
            <span>
              {t("study.answered", { count: answered })} &middot;{" "}
              {t("study.correct", { count: correctCount, percent: accuracy })}
            </span>
          </div>

          {current && (
            <StudyCard
              key={`${current.cardId}:${current.direction}:${answered}`}
              item={current}
              onAnswer={handleAnswer}
            />
          )}

          <div className="toolbar" style={{ marginTop: 24, justifyContent: "center" }}>
            <Link to={backTo} className="button">
              {t("study.end")}
            </Link>
          </div>
        </>
      )}
    </div>
  );
}

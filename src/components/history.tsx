"use client";

import { useState } from "react";
import { History, ArrowUpRight, RotateCcw, Check } from "lucide-react";
import { api } from "@/lib/client";
import type { Workspace, QuestionView } from "@/lib/types";
import { Activity } from "./dashboard";

function ReviewReference({
  review,
  userId,
}: {
  review: Workspace["recentReviews"][number];
  userId: string;
}) {
  const [loadedAnswer, setLoadedAnswer] = useState<string | null>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const answer = review.questionAnswer ?? loadedAnswer;

  async function loadAnswer() {
    if (answer !== undefined || pending) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await api<{ questionAnswer: string | null }>(
        "/api/reviews?eventId=" + encodeURIComponent(review.id),
        undefined,
        { userId },
      );
      setLoadedAnswer(result.questionAnswer);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <details
      className="past-answer"
      onToggle={(event) => {
        if (event.currentTarget.open) void loadAnswer();
      }}
    >
      <summary>当时的参考答案</summary>
      {answer && <p>{answer}</p>}
      {pending && <p role="status">正在读取参考答案…</p>}
      {failed && (
        <p>
          参考答案暂时无法读取。{" "}
          <button
            type="button"
            className="text-button"
            onClick={() => void loadAnswer()}
          >
            重试
          </button>
        </p>
      )}
    </details>
  );
}

export function HistoryView({
  data,
  onQuestion,
}: {
  data: Workspace;
  onQuestion: (q: QuestionView) => void;
}) {
  const labels = ["", "忘了", "困难", "记得", "轻松"];
  return (
    <div className="page history-page">
      <div className="page-heading">
        <div>
          <h1>回顾记录</h1>
          <p className="muted">{data.stats.totalReviews} 次复习</p>
        </div>
      </div>
      <section className="history-activity">
        <div className="section-heading">
          <h2>最近半年的积累</h2>
          <span>连续学习 {data.stats.streak} 天</span>
        </div>
        <Activity data={data} days={182} />
      </section>
      <div className="question-list-panel">
        <div className="list-toolbar">
          <h2>最近 30 次复习</h2>
        </div>
        {data.recentReviews.length ? (
          data.recentReviews.map((r) => {
            const currentQuestion = data.questions.find(
              (q) => q.id === r.questionId,
            );
            const renamedSinceReview =
              Boolean(currentQuestion) && currentQuestion!.title !== r.title;
            return (
              <div className="history-row" key={r.id}>
                <span
                  className={`history-icon rating-${["", "again", "hard", "good", "easy"][r.rating] ?? "good"}`}
                >
                  {r.rating === 1 ? (
                    <RotateCcw size={16} />
                  ) : (
                    <Check size={16} />
                  )}
                </span>
                <div>
                  <button
                    onClick={() => {
                      if (currentQuestion) onQuestion(currentQuestion);
                    }}
                  >
                    {r.title}
                    <ArrowUpRight size={13} />
                  </button>
                  {renamedSinceReview && (
                    <small className="history-renamed-note">
                      现题名：{currentQuestion!.title}
                    </small>
                  )}
                  <p>
                    {new Intl.DateTimeFormat("zh-CN", {
                      timeZone: data.settings.timeZone,
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    }).format(new Date(r.createdAt))}
                  </p>
                  {r.answer && (
                    <details className="past-answer">
                      <summary>我的作答</summary>
                      <p>{r.answer}</p>
                    </details>
                  )}
                  {(r.questionAnswer || r.hasQuestionAnswer) && (
                    <ReviewReference review={r} userId={data.user.id} />
                  )}
                </div>
                <span className="tag">{labels[r.rating]}</span>
              </div>
            );
          })
        ) : (
          <div className="empty-state">
            <History size={32} />
            <h3>还没有复习记录</h3>
            <p>完成任意题目「开始答题」或每日复习自评后，记录会显示在这里。</p>
          </div>
        )}
      </div>
    </div>
  );
}

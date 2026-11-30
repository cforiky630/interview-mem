"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { RequestError } from "@/lib/client";
import type {
  ChatConceptApproval,
  ChatConceptChange,
  ChatConceptDecision,
} from "@/lib/types";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

const statusLabels = {
  pending: "待审批",
  applied: "已执行",
  rejected: "已拒绝",
};

function changeLabel(change: ChatConceptChange) {
  if (change.action === "create") return "新增";
  if (change.action === "delete") return "删除";
  return change.before.folderId === change.after.folderId ? "修改" : "移动";
}

function ChangeDetails({ change }: { change: ChatConceptChange }) {
  const before = change.action === "create" ? undefined : change.before;
  const after = change.action === "delete" ? undefined : change.after;
  const rows = [
    { label: "名称", before: before?.term, after: after?.term },
    { label: "文件夹", before: before?.folderPath, after: after?.folderPath },
    {
      label: "别名",
      before: before && (before.aliases.join("、") || "无"),
      after: after && (after.aliases.join("、") || "无"),
    },
    { label: "释义", before: before?.definition, after: after?.definition },
  ].filter((row) => row.before !== row.after);
  const annotationCount =
    change.action === "create" ? 0 : (change.annotations?.count ?? 0);
  return (
    <li className="concept-approval-change">
      <strong>
        {changeLabel(change)}「{before?.term ?? after?.term}」
      </strong>
      <dl>
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            {row.before !== undefined && (
              <dd>
                {after && <span className="muted">原内容</span>}
                {row.before}
              </dd>
            )}
            {row.after !== undefined && (
              <dd>
                {before && <span className="muted">变更后</span>}
                {row.after}
              </dd>
            )}
          </div>
        ))}
      </dl>
      {annotationCount > 0 && (
        <small className="muted">
          {change.action === "delete"
            ? `将解除 ${annotationCount} 条批注的概念关联，批注内容保留。`
            : `将同步 ${annotationCount} 条关联批注的释义。`}
        </small>
      )}
    </li>
  );
}

export function ConceptApprovalCard({
  approval,
  busy,
  onDecision,
}: {
  approval: ChatConceptApproval;
  busy: boolean;
  onDecision: (decision: ChatConceptDecision) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<RequestError | null>(null);
  const [submitting, setSubmitting] = useState<ChatConceptDecision | null>(
    null,
  );
  const pending = approval.status === "pending";
  const deletesConcepts = approval.changes.some(
    (change) => change.action === "delete",
  );
  async function decide(decision: ChatConceptDecision) {
    setSubmitting(decision);
    try {
      if (await onDecision(decision)) setOpen(false);
    } catch (error) {
      if (error instanceof RequestError) setProblem(error);
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <>
      <div className="chat-edit-card">
        <strong>概念变更 · {approval.changes.length} 项</strong>
        <p>{statusLabels[approval.status]}</p>
        <div className="chat-edit-actions">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setOpen(true)}
          >
            {pending ? "审阅变更" : "查看变更"}
          </Button>
        </div>
      </div>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!submitting) setOpen(value);
        }}
        title={pending ? "审批概念变更" : "概念变更详情"}
        description={
          pending
            ? "请核对每项变更。批准后会一次执行整份提案。"
            : statusLabels[approval.status]
        }
      >
        <div className="dialog-form">
          <ol className="concept-approval-changes">
            {approval.changes.map((change, index) => (
              <ChangeDetails key={index} change={change} />
            ))}
          </ol>
          {problem && (
            <p className="form-error-inline" role="alert">
              {problem.message}
            </p>
          )}
        </div>
        <div className="dialog-footer">
          <Button
            type="button"
            variant="outline"
            autoFocus
            disabled={!!submitting}
            onClick={() => setOpen(false)}
          >
            关闭
          </Button>
          {pending && (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={
                  busy ||
                  !!submitting ||
                  problem?.code === "CONCEPT_APPROVAL_RESOLVED"
                }
                onClick={() => void decide("reject")}
              >
                {submitting === "reject" && (
                  <Loader2 size={14} className="spin" />
                )}
                拒绝提案
              </Button>
              <Button
                type="button"
                variant={deletesConcepts ? "danger" : "default"}
                disabled={busy || !!submitting || problem !== null}
                onClick={() => void decide("approve")}
              >
                {submitting === "approve" && (
                  <Loader2 size={14} className="spin" />
                )}
                批准并执行
              </Button>
            </>
          )}
        </div>
      </Dialog>
    </>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Rss } from "lucide-react";
import { toast } from "sonner";
import {
  batchSubscribeDecks,
  subscribeAllByAuthor,
  type WorkspaceMutate,
} from "@/lib/client";
import { ROOT_FOLDER_LABEL, buildFolderIndex } from "@/lib/folders";
import type { DeckView } from "@/lib/types";
import {
  FolderPickerPanel,
  buildDeckFolderPickerItems,
  createOwnedFolderOption,
} from "./folder-picker";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

export type SubscribeTarget =
  | {
      kind: "single";
      deckId: string;
      title: string;
      ownerName: string;
      count: number;
    }
  | {
      kind: "batch";
      deckIds: string[];
      count: number;
    }
  | {
      kind: "authorAll";
      authorId: string;
      authorName: string;
      count: number;
    };

export function SubscribeDialog({
  target,
  decks,
  mutate,
  onClose,
  onSubscribed,
}: {
  target: SubscribeTarget | null;
  decks: readonly DeckView[];
  mutate: WorkspaceMutate;
  onClose: () => void;
  onSubscribed?: (target: SubscribeTarget, folderId: string | null) => void;
}) {
  const index = useMemo(() => buildFolderIndex(decks), [decks]);
  const items = useMemo(() => buildDeckFolderPickerItems(decks), [decks]);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inlineBusy, setInlineBusy] = useState(false);
  const cancelInlineRef = useRef<(() => boolean) | null>(null);

  const targetKey = !target
    ? ""
    : target.kind === "single"
      ? `single:${target.deckId}`
      : target.kind === "batch"
        ? `batch:${target.deckIds.join(",")}`
        : `author:${target.authorId}`;

  const initializedKeyRef = useRef("");
  useEffect(() => {
    if (!targetKey) {
      initializedKeyRef.current = "";
      return;
    }
    if (initializedKeyRef.current === targetKey) return;
    initializedKeyRef.current = targetKey;
    setTargetId(null);
  }, [targetKey]);

  const handleCreateFolder = useCallback(
    (title: string, parentId: string | null) =>
      createOwnedFolderOption(mutate, title, parentId),
    [mutate],
  );

  if (!target) return null;

  const totalBusy = busy || inlineBusy;
  const targetPath = targetId ? index.pathOf(targetId) : ROOT_FOLDER_LABEL;

  const dialogTitle =
    target.kind === "batch"
      ? `批量订阅 ${target.count} 份资料`
      : target.kind === "authorAll"
        ? `订阅「${target.authorName}」的全部公开资料`
        : `订阅「${target.title}」`;

  const dialogDescription =
    target.kind === "single"
      ? `作者 ${target.ownerName} · ${target.count} 道题 · 选择存放到你的哪个文件夹，个人笔记与复习进度始终私有`
      : target.kind === "authorAll"
        ? `将订阅共 ${target.count} 份公开资料并保存到所选位置，作者后续更新可自主选择是否同步`
        : `选择存放位置（可搜索或直接新建文件夹），所有个人笔记与复习进度始终私有`;

  const confirmLabel =
    target.kind === "batch"
      ? `确认订阅 (${target.count})`
      : target.kind === "authorAll"
        ? `一键订阅 (${target.count})`
        : "确认订阅";

  async function handleConfirm() {
    if (!target || totalBusy) return;
    setBusy(true);
    try {
      if (target.kind === "single") {
        const res = await mutate("/api/decks", {
          action: "subscribe",
          deckId: target.deckId,
          folderId: targetId,
        });
        if (res) {
          toast.success(
            `已订阅「${target.title}」并放入「${targetPath}」，作者更新时可自行选择是否同步。`,
          );
          onClose();
          onSubscribed?.(target, targetId);
        }
        return;
      }
      if (target.kind === "batch") {
        const res = await batchSubscribeDecks(
          mutate,
          target.deckIds,
          targetId,
        );
        if (res) {
          const added = Number(res.subscribed ?? target.deckIds.length);
          toast.success(`已批量订阅 ${added} 份资料并放入「${targetPath}」。`);
          onClose();
          onSubscribed?.(target, targetId);
        }
        return;
      }
      const res = await subscribeAllByAuthor(
        mutate,
        target.authorId,
        targetId,
      );
      if (res) {
        const count = Number(res.subscribed ?? 0);
        toast.success(
          count > 0
            ? `已订阅「${target.authorName}」的 ${count} 份公开资料并放入「${targetPath}」。`
            : `你已订阅「${target.authorName}」的全部公开资料。`,
        );
        onClose();
        onSubscribed?.(target, targetId);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !totalBusy) onClose();
      }}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          !e.nativeEvent.isComposing &&
          cancelInlineRef.current?.()
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      title={dialogTitle}
      description={dialogDescription}
      className="folder-move-dialog"
    >
      <div className="dialog-form">
        <FolderPickerPanel
          key={targetKey}
          items={items}
          value={targetId}
          onChange={setTargetId}
          rootLabel={ROOT_FOLDER_LABEL}
          disabled={busy}
          autoFocusSearch
          onCreateFolder={handleCreateFolder}
          onBusyChange={setInlineBusy}
          cancelInlineRef={cancelInlineRef}
        />
      </div>

      <div className="dialog-footer">
        <span className="muted small" style={{ marginRight: "auto" }}>
          存入：{targetPath}
        </span>
        <Button variant="ghost" disabled={totalBusy} onClick={onClose}>
          取消
        </Button>
        <Button disabled={totalBusy} onClick={() => void handleConfirm()}>
          {busy ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <Rss size={15} />
          )}{" "}
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}

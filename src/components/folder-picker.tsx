"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import {
  Check,
  ChevronDown,
  Folder,
  FolderPlus,
  Home,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import {
  createConceptFolder,
  createFolder,
  type WorkspaceMutate,
} from "@/lib/client";
import {
  CONCEPT_ROOT_LABEL,
  buildConceptFolderIndex,
} from "@/lib/concepts";
import { getDeviceProfile, useDeviceProfile } from "@/lib/device-profile";
import {
  MAX_FOLDER_DEPTH,
  ROOT_FOLDER_LABEL,
  buildFolderIndex,
  validateFolderTitle,
} from "@/lib/folders";
import type { ConceptFolderView, DeckView } from "@/lib/types";
import { cn } from "@/lib/utils";
import { isImeComposing } from "./folder-dialogs";
import { Button } from "./ui/button";

export type FolderPickerItem = {
  id: string;
  title: string;
  path: string;
  depth: number;
  color: string;
  disabledReason?: string;
};

export function buildDeckFolderPickerItems(
  decks: readonly DeckView[],
  options?: {
    disabledReasons?: ReadonlyMap<string, string>;
    excludeIds?: ReadonlySet<string>;
  },
): FolderPickerItem[] {
  const index = buildFolderIndex(decks);
  const exclude = options?.excludeIds;
  const reasons = options?.disabledReasons;
  return index.flatOwned
    .filter((item) => !exclude?.has(item.folder.id))
    .map((item) => ({
      id: item.folder.id,
      title: item.folder.title,
      path: item.path,
      depth: item.depth,
      color: item.folder.color || "sage",
      ...(reasons?.get(item.folder.id)
        ? { disabledReason: reasons.get(item.folder.id) }
        : {}),
    }));
}

export function buildConceptFolderPickerItems(
  folders: readonly ConceptFolderView[],
  options?: {
    disabledReasons?: ReadonlyMap<string, string>;
    excludeIds?: ReadonlySet<string>;
  },
): FolderPickerItem[] {
  const index = buildConceptFolderIndex(folders);
  const exclude = options?.excludeIds;
  const reasons = options?.disabledReasons;
  return index.flatList
    .filter((item) => !exclude?.has(item.folder.id))
    .map((item) => ({
      id: item.folder.id,
      title: item.folder.title,
      path: item.path,
      depth: item.depth,
      color: item.folder.color || "sage",
      ...(reasons?.get(item.folder.id)
        ? { disabledReason: reasons.get(item.folder.id) }
        : {}),
    }));
}

export async function createOwnedFolderOption(
  mutate: WorkspaceMutate,
  title: string,
  parentId: string | null,
): Promise<string | null> {
  const res = await createFolder(mutate, { title, parentId });
  if (!res) return null;
  const createdId =
    (res.deck as { id?: string } | undefined)?.id ??
    (typeof res.id === "string" ? res.id : "");
  return createdId || null;
}

export async function createConceptFolderOption(
  mutate: WorkspaceMutate,
  title: string,
  parentId: string | null,
): Promise<string | null> {
  const res = await createConceptFolder(mutate, { title, parentId });
  if (!res) return null;
  const createdId =
    (res.folder as { id?: string } | undefined)?.id ??
    (typeof res.id === "string" ? res.id : "");
  return createdId || null;
}

export function FolderPickerPanel({
  items,
  value,
  onChange,
  rootLabel,
  allowRoot = true,
  currentDepth,
  maxDepth = MAX_FOLDER_DEPTH,
  disabled = false,
  searchPlaceholder = "搜索目标文件夹名称或路径…",
  autoFocusSearch = false,
  compact = false,
  onCreateFolder,
  onBusyChange,
  onSelectDone,
  cancelInlineRef,
}: {
  items: readonly FolderPickerItem[];
  value: string | null;
  onChange: (folderId: string | null) => void;
  rootLabel: string;
  allowRoot?: boolean;
  currentDepth?: number;
  maxDepth?: number;
  disabled?: boolean;
  searchPlaceholder?: string;
  autoFocusSearch?: boolean;
  compact?: boolean;
  onCreateFolder?: (
    title: string,
    parentId: string | null,
  ) => Promise<string | null>;
  onBusyChange?: (busy: boolean) => void;
  onSelectDone?: (folderId: string | null) => void;
  cancelInlineRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const [search, setSearch] = useState("");
  const [creatingInline, setCreatingInline] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const inlineErrorId = useId();
  const inlineInputRef = useRef<HTMLInputElement>(null);

  const itemById = useMemo(() => {
    const map = new Map<string, FolderPickerItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const key = item.title.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q),
    );
  }, [items, search]);

  const selectedItem = value ? itemById.get(value) : undefined;
  const targetPath = selectedItem ? selectedItem.path : rootLabel;
  const resolvedDepth =
    currentDepth ?? (selectedItem ? selectedItem.depth : 0);
  const canCreateHere =
    Boolean(onCreateFolder) &&
    (value === null || resolvedDepth < maxDepth);

  const cancelInline = useCallback((): boolean => {
    if (!creatingInline) return false;
    setCreatingInline(false);
    setNewFolderName("");
    return true;
  }, [creatingInline]);

  useEffect(() => {
    if (!cancelInlineRef) return;
    cancelInlineRef.current = cancelInline;
    return () => {
      cancelInlineRef.current = null;
    };
  }, [cancelInlineRef, cancelInline]);

  useEffect(() => {
    if (!creatingInline) return;
    const raf = requestAnimationFrame(() => {
      inlineInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [creatingInline]);

  const isBusy = disabled || creatingBusy;
  const inlineNameError = newFolderName.trim()
    ? validateFolderTitle(newFolderName)
    : null;
  const canCreateInline =
    Boolean(onCreateFolder) &&
    !isBusy &&
    Boolean(newFolderName.trim()) &&
    !inlineNameError &&
    canCreateHere;

  async function handleInlineCreate() {
    if (!onCreateFolder || !canCreateInline) return;
    setCreatingBusy(true);
    onBusyChange?.(true);
    try {
      const createdId = await onCreateFolder(newFolderName.trim(), value);
      if (createdId) {
        onChange(createdId);
        setSearch("");
        setNewFolderName("");
        setCreatingInline(false);
        toast.success("已新建文件夹并选中。");
        onSelectDone?.(createdId);
      }
    } finally {
      setCreatingBusy(false);
      onBusyChange?.(false);
    }
  }

  return (
    <>
      <div className="folder-move-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={searchPlaceholder}
          aria-label="搜索目标文件夹"
          disabled={isBusy}
          autoFocus={autoFocusSearch}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="search"
        />
      </div>

      <div
        className={cn("folder-move-list", compact && "is-compact")}
        role="listbox"
        aria-label="选择目标位置"
      >
        {allowRoot && !search.trim() && (
          <button
            type="button"
            role="option"
            aria-selected={value === null}
            className={`folder-move-item ${value === null ? "is-selected" : ""}`}
            disabled={isBusy}
            onClick={() => {
              onChange(null);
              onSelectDone?.(null);
            }}
          >
            <Home size={15} />
            <span className="folder-move-title">{rootLabel}</span>
            <span className="folder-move-hint">根目录</span>
            {value === null && <Check size={15} className="folder-move-check" />}
          </button>
        )}
        {filteredItems.map((item) => {
          const selected = value === item.id;
          const hasDuplicateName =
            (titleCounts.get(item.title.trim().toLowerCase()) ?? 0) > 1;
          const showFullPath = Boolean(search.trim()) || hasDuplicateName;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={selected}
              disabled={isBusy || Boolean(item.disabledReason)}
              className={`folder-move-item color-${item.color} ${selected ? "is-selected" : ""} ${item.disabledReason ? "is-disabled" : ""}`}
              style={{
                paddingLeft: search.trim()
                  ? "12px"
                  : `${12 + Math.max(0, item.depth - 1) * 16}px`,
              }}
              onClick={() => {
                onChange(item.id);
                onSelectDone?.(item.id);
              }}
            >
              <Folder size={15} className="folder-tree-icon" />
              <span className="folder-move-text">
                <span className="folder-move-title">{item.title}</span>
                {showFullPath && (
                  <span className="folder-move-path">{item.path}</span>
                )}
              </span>
              {item.disabledReason ? (
                <span className="folder-move-hint">{item.disabledReason}</span>
              ) : selected ? (
                <Check size={15} className="folder-move-check" />
              ) : null}
            </button>
          );
        })}
        {filteredItems.length === 0 && (
          <p className="muted small" style={{ padding: "12px" }}>
            没有匹配的文件夹。
          </p>
        )}
      </div>

      {onCreateFolder &&
        (!creatingInline ? (
          <div className="folder-move-inline-trigger">
            <button
              type="button"
              className="text-button"
              disabled={isBusy || !canCreateHere}
              onClick={() => setCreatingInline(true)}
            >
              <FolderPlus size={14} /> 在「{targetPath}」下新建文件夹
            </button>
          </div>
        ) : (
          <div
            className="folder-move-inline-form"
            data-folder-inline-create="true"
          >
            <input
              ref={inlineInputRef}
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !isImeComposing(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelInline();
                  return;
                }
                if (
                  e.key === "Enter" &&
                  !isImeComposing(e) &&
                  canCreateInline
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  void handleInlineCreate();
                }
              }}
              placeholder="输入新文件夹名称"
              aria-label="新文件夹名称"
              aria-invalid={Boolean(inlineNameError)}
              aria-describedby={inlineNameError ? inlineErrorId : undefined}
              maxLength={80}
              disabled={isBusy}
              autoCorrect="off"
              autoCapitalize="none"
            />
            <div className="folder-move-inline-actions">
              <Button
                type="button"
                size="sm"
                disabled={!canCreateInline}
                onClick={() => void handleInlineCreate()}
              >
                新建
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="取消新建文件夹"
                disabled={isBusy}
                onClick={() => {
                  setCreatingInline(false);
                  setNewFolderName("");
                }}
              >
                取消
              </Button>
            </div>
            {inlineNameError && (
              <small id={inlineErrorId} role="alert" className="danger-text">
                {inlineNameError}
              </small>
            )}
          </div>
        ))}
    </>
  );
}

export function FolderPickerField({
  id,
  ariaLabel,
  items,
  value,
  onChange,
  rootLabel,
  allowRoot = true,
  maxDepth = MAX_FOLDER_DEPTH,
  disabled = false,
  compact = false,
  className,
  popoverLabel,
  onCreateFolder,
}: {
  id?: string;
  ariaLabel?: string;
  items: readonly FolderPickerItem[];
  value: string | null;
  onChange: (folderId: string | null) => void;
  rootLabel: string;
  allowRoot?: boolean;
  maxDepth?: number;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  popoverLabel?: string;
  onCreateFolder?: (
    title: string,
    parentId: string | null,
  ) => Promise<string | null>;
}) {
  const { isMobileShell } = useDeviceProfile();
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [inlineBusy, setInlineBusy] = useState(false);
  const inlineBusyRef = useRef(inlineBusy);
  inlineBusyRef.current = inlineBusy;
  const [sessionId, setSessionId] = useState(0);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelInlineRef = useRef<(() => boolean) | null>(null);
  const closingRef = useRef(false);
  const closeTokenRef = useRef(0);

  const selectedItem = useMemo(
    () => (value ? items.find((item) => item.id === value) : undefined),
    [items, value],
  );
  const displayPath = selectedItem ? selectedItem.path : rootLabel;
  const sheetTitle = popoverLabel || ariaLabel || "选择文件夹";

  const requestClose = useCallback(
    (restoreFocus: "keyboard" | "none" = "none") => {
      const token = ++closeTokenRef.current;
      if (restoreFocus === "keyboard") {
        triggerRef.current?.focus({ preventScroll: true });
      }
      const panel = panelRef.current;
      if (!panel || (!open && !closingRef.current)) {
        closingRef.current = false;
        setClosing(false);
        setOpen(false);
        return;
      }
      closingRef.current = true;
      setClosing(true);
      setOpen(false);

      void (async () => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        if (closeTokenRef.current !== token) return;
        const animations = panel.getAnimations({ subtree: true });
        if (animations.length > 0) {
          await Promise.race([
            Promise.allSettled(animations.map((a) => a.finished)),
            new Promise((resolve) => setTimeout(resolve, 320)),
          ]);
        }
        if (closeTokenRef.current !== token) return;
        if (typeof panel.hidePopover === "function" && panel.matches(":popover-open")) {
          panel.hidePopover();
        }
        closingRef.current = false;
        setClosing(false);
      })();
    },
    [open],
  );

  useEffect(() => {
    if (disabled && open) {
      requestClose("none");
    }
  }, [disabled, open, requestClose]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!open && !closing && panel && typeof panel.hidePopover === "function" && panel.matches(":popover-open")) {
      panel.hidePopover();
    }
  }, [open, closing]);

  useEffect(() => {
    const panel = panelRef.current;
    return () => {
      if (panel && typeof panel.hidePopover === "function" && panel.matches(":popover-open")) {
        panel.hidePopover();
      }
    };
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !root || !trigger || !panel) return;

    const isMobile = getDeviceProfile().isMobileShell;
    panel.dataset.sheet = isMobile ? "true" : "false";
    const floating = typeof panel.showPopover === "function";
    if (floating && !panel.matches(":popover-open")) {
      panel.showPopover();
    }

    const viewport = window.visualViewport;
    const place = () => {
      if (getDeviceProfile().isMobileShell) {
        panel.dataset.sheet = "true";
        panel.style.left = "";
        panel.style.top = "";
        panel.style.right = "";
        panel.style.bottom = "";
        panel.style.width = "";
        panel.style.maxWidth = "";
        panel.style.maxHeight = "";
        panel.style.transformOrigin = "";
        return;
      }
      panel.dataset.sheet = "false";
      const bounds = trigger.getBoundingClientRect();
      const margin = 8;
      const gap = 6;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const vpWidth = viewport?.width ?? document.documentElement.clientWidth;
      const vpHeight = viewport?.height ?? window.innerHeight;
      const right = left + vpWidth;
      const bottom = top + vpHeight;

      if (bounds.bottom <= top || bounds.top >= bottom) {
        requestClose("none");
        return;
      }

      const maxWidth = Math.max(220, right - left - 2 * margin);
      const targetWidth = Math.min(maxWidth, Math.max(bounds.width, 304));
      panel.style.width = `${targetWidth}px`;
      panel.style.maxWidth = `${maxWidth}px`;

      const x = Math.max(
        left + margin,
        Math.min(bounds.left, right - margin - targetWidth),
      );
      const below = bottom - margin - bounds.bottom - gap;
      const above = bounds.top - gap - top - margin;
      const neededHeight = Math.min(
        380,
        panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
      );
      const opensAbove = neededHeight > below && above > below;
      const availableVertical = Math.max(160, opensAbove ? above : below);
      panel.style.maxHeight = `${Math.min(420, availableVertical)}px`;
      const measuredHeight = panel.offsetHeight;
      if (floating) {
        panel.style.left = `${x}px`;
        panel.style.top = `${
          opensAbove
            ? Math.max(top + margin, bounds.top - gap - measuredHeight)
            : bounds.bottom + gap
        }px`;
      } else {
        panel.style.left = "0px";
        panel.style.top = opensAbove ? "auto" : "calc(100% + 6px)";
        panel.style.bottom = opensAbove ? "calc(100% + 6px)" : "auto";
      }
      panel.style.transformOrigin = opensAbove ? "bottom left" : "top left";
    };

    place();

    const onOutside = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("[data-sonner-toaster]")) return;
      if (root.contains(target)) return;
      if (!inlineBusyRef.current) requestClose("none");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (cancelInlineRef.current?.()) {
        return;
      }
      if (!inlineBusyRef.current) {
        requestClose("keyboard");
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && panel.contains(target)) return;
      place();
    };
    const resizeObserver =
      !isMobile && typeof ResizeObserver === "function"
        ? new ResizeObserver(() => place())
        : null;
    resizeObserver?.observe(panel);

    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", place);
    if (!isMobile) window.addEventListener("scroll", onScroll, true);
    viewport?.addEventListener("resize", place);
    if (!isMobile) viewport?.addEventListener("scroll", onScroll);

    return () => {
      resizeObserver?.disconnect();
      if (
        floating &&
        !closingRef.current &&
        panel.matches(":popover-open")
      ) {
        panel.hidePopover();
      }
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", onScroll);
    };
  }, [open, isMobileShell, requestClose]);

  function toggleOpen() {
    if (disabled || inlineBusy) return;
    if (open) {
      requestClose("none");
      return;
    }
    closeTokenRef.current += 1;
    closingRef.current = false;
    setClosing(false);
    setSessionId((n) => n + 1);
    setOpen(true);
  }

  return (
    <div
      ref={rootRef}
      className={cn("folder-picker-field", compact && "is-compact", className)}
    >
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={cn(
          "folder-picker-trigger",
          compact && "is-compact",
          open && "is-open",
        )}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={panelId}
        disabled={disabled}
        title={displayPath}
        onClick={toggleOpen}
      >
        {selectedItem ? (
          <Folder
            size={compact ? 14 : 15}
            className={`folder-picker-trigger-icon color-${selectedItem.color}`}
            aria-hidden="true"
          />
        ) : (
          <Home
            size={compact ? 14 : 15}
            className="folder-picker-trigger-icon"
            aria-hidden="true"
          />
        )}
        <span className="folder-picker-trigger-label">{displayPath}</span>
        <ChevronDown
          size={14}
          className="folder-picker-chevron"
          aria-hidden="true"
        />
      </button>

      {(open || closing) && (
        <div
          ref={panelRef}
          id={panelId}
          popover="manual"
          className="folder-picker-popover"
          data-open={open ? "true" : "false"}
          data-sheet={isMobileShell ? "true" : "false"}
          data-closing={closing ? "" : undefined}
        >
          {isMobileShell ? (
            <>
              <div
                className="action-sheet-backdrop"
                onClick={() => {
                  if (!inlineBusy) requestClose("none");
                }}
              />
              <div
                className="action-sheet-card folder-picker-sheet-card"
                role="dialog"
                aria-modal="true"
                aria-label={sheetTitle}
              >
                <div className="sheet-grabber" aria-hidden="true" />
                <div className="action-sheet-title">{sheetTitle}</div>
                <div className="folder-picker-sheet-body">
                  <FolderPickerPanel
                    key={sessionId}
                    items={items}
                    value={value}
                    onChange={onChange}
                    rootLabel={rootLabel}
                    allowRoot={allowRoot}
                    maxDepth={maxDepth}
                    disabled={disabled}
                    compact
                    onCreateFolder={onCreateFolder}
                    onBusyChange={setInlineBusy}
                    onSelectDone={() => requestClose("none")}
                    cancelInlineRef={cancelInlineRef}
                  />
                </div>
                <button
                  type="button"
                  className="action-sheet-cancel"
                  disabled={inlineBusy}
                  onClick={() => requestClose("none")}
                >
                  取消
                </button>
              </div>
            </>
          ) : (
            <FolderPickerPanel
              key={sessionId}
              items={items}
              value={value}
              onChange={onChange}
              rootLabel={rootLabel}
              allowRoot={allowRoot}
              maxDepth={maxDepth}
              disabled={disabled}
              compact
              autoFocusSearch
              onCreateFolder={onCreateFolder}
              onBusyChange={setInlineBusy}
              onSelectDone={() => requestClose("none")}
              cancelInlineRef={cancelInlineRef}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function DeckFolderPickerField({
  decks,
  mutate,
  value,
  onChange,
  rootLabel = ROOT_FOLDER_LABEL,
  excludeIds,
  disabledReasons,
  allowInlineCreate = true,
  ...rest
}: {
  id?: string;
  ariaLabel?: string;
  decks: readonly DeckView[];
  mutate: WorkspaceMutate;
  value: string | null;
  onChange: (folderId: string | null) => void;
  rootLabel?: string;
  allowRoot?: boolean;
  excludeIds?: ReadonlySet<string>;
  disabledReasons?: ReadonlyMap<string, string>;
  allowInlineCreate?: boolean;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  popoverLabel?: string;
}) {
  const items = useMemo(
    () => buildDeckFolderPickerItems(decks, { excludeIds, disabledReasons }),
    [decks, excludeIds, disabledReasons],
  );
  const handleCreateFolder = useCallback(
    (title: string, parentId: string | null) =>
      createOwnedFolderOption(mutate, title, parentId),
    [mutate],
  );

  return (
    <FolderPickerField
      {...rest}
      items={items}
      value={value}
      onChange={onChange}
      rootLabel={rootLabel}
      maxDepth={MAX_FOLDER_DEPTH}
      onCreateFolder={allowInlineCreate ? handleCreateFolder : undefined}
    />
  );
}

export function ConceptFolderPickerField({
  folders,
  mutate,
  value,
  onChange,
  rootLabel = CONCEPT_ROOT_LABEL,
  excludeIds,
  disabledReasons,
  allowInlineCreate = true,
  ...rest
}: {
  id?: string;
  ariaLabel?: string;
  folders: readonly ConceptFolderView[];
  mutate: WorkspaceMutate;
  value: string | null;
  onChange: (folderId: string | null) => void;
  rootLabel?: string;
  allowRoot?: boolean;
  excludeIds?: ReadonlySet<string>;
  disabledReasons?: ReadonlyMap<string, string>;
  allowInlineCreate?: boolean;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  popoverLabel?: string;
}) {
  const items = useMemo(
    () =>
      buildConceptFolderPickerItems(folders, { excludeIds, disabledReasons }),
    [folders, excludeIds, disabledReasons],
  );
  const handleCreateFolder = useCallback(
    (title: string, parentId: string | null) =>
      createConceptFolderOption(mutate, title, parentId),
    [mutate],
  );

  return (
    <FolderPickerField
      {...rest}
      items={items}
      value={value}
      onChange={onChange}
      rootLabel={rootLabel}
      maxDepth={MAX_FOLDER_DEPTH}
      onCreateFolder={allowInlineCreate ? handleCreateFolder : undefined}
    />
  );
}

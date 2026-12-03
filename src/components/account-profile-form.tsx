"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import type { Workspace } from "@/lib/types";
import {
  DISPLAY_NAME_MAX_LENGTH,
  normalizeDisplayName,
} from "@/lib/user-display";
import { AccountEmailForm } from "./account-email-form";
import { Button } from "./ui/button";

export function AccountProfileForm({
  account,
  open,
}: {
  account: Workspace["user"];
  open: boolean;
}) {
  return (
    <>
      <NicknameForm account={account} />
      <AccountEmailForm account={account} open={open} />
    </>
  );
}

function NicknameForm({
  account,
}: {
  account: Pick<Workspace["user"], "id" | "name">;
}) {
  const [draft, setDraft] = useState(account.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const name = normalizeDisplayName(draft);

  useEffect(() => setDraft(account.name), [account.name]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name || name === account.name || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await authClient.updateUser({
        name,
        fetchOptions: { headers: { "X-Workspace-User": account.id } },
      });
      if (result.error) {
        setError(result.error.message || "昵称暂时无法保存，请稍后再试。");
        return;
      }
      setDraft(name);
      toast.success("昵称已更新。");
    } catch {
      setError("昵称暂时无法保存，请稍后再试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="settings-section-group" onSubmit={save}>
      <div className="settings-card-group">
        <div className="settings-row">
          <label className="field w-full">
            昵称
            <input
              ref={nameInput}
              name="name"
              autoComplete="nickname"
              maxLength={DISPLAY_NAME_MAX_LENGTH}
              required
              value={draft}
              disabled={busy}
              onChange={(event) => {
                setDraft(event.target.value);
                setError("");
              }}
            />
          </label>
        </div>
      </div>
      {error && (
        <p className="danger-text" role="alert">
          {error}
        </p>
      )}
      <div className="settings-actions-row">
        <Button
          type="submit"
          disabled={!name || name === account.name || busy}
          onMouseDown={(event) => {
            // Keep keyboard dismissal from moving the button before the click.
            if (document.activeElement === nameInput.current)
              event.preventDefault();
          }}
        >
          {busy ? "保存中…" : "保存昵称"}
        </Button>
      </div>
    </form>
  );
}

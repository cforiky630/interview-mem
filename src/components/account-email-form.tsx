"use client";

import { useEffect, useState, type FormEvent, type MouseEvent } from "react";
import { toast } from "sonner";
import { authClient, formatAuthError } from "@/lib/auth-client";
import type { Workspace } from "@/lib/types";
import { Button } from "./ui/button";

type VerificationStatus = "loading" | "enabled" | "disabled" | "unavailable";

const verificationMessages = {
  loading: "正在检查邮箱验证码服务…",
  enabled: "",
  disabled: "启用邮箱验证码服务后可修改邮箱。",
  unavailable: "暂时无法读取邮箱验证码服务状态，请重新打开个人资料后再试。",
} satisfies Record<VerificationStatus, string>;

export function AccountEmailForm({
  account,
  open,
}: {
  account: Pick<Workspace["user"], "email" | "id">;
  open: boolean;
}) {
  const { refetch } = authClient.useSession();
  const [draft, setDraft] = useState(account.email);
  const [verificationStatus, setVerificationStatus] =
    useState<VerificationStatus>("loading");
  const [requestedEmail, setRequestedEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [action, setAction] = useState<"send" | "save" | null>(null);
  const [error, setError] = useState("");

  const newEmail = draft.trim().toLowerCase();
  const canChangeEmail = verificationStatus === "enabled";
  const isChanged =
    Boolean(newEmail) && newEmail !== account.email.toLowerCase();
  const needsCode = isChanged && newEmail === requestedEmail;
  const codeIsComplete = /^[0-9]{6}$/.test(otp);
  const fetchOptions = { headers: { "X-Workspace-User": account.id } };

  useEffect(() => {
    setDraft(account.email);
    setRequestedEmail("");
    setOtp("");
    setError("");
  }, [account.email]);

  useEffect(() => {
    if (!open) return;
    setVerificationStatus("loading");
    const controller = new AbortController();
    fetch("/api/auth-config", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Auth config unavailable");
        const config: { emailOtpEnabled: boolean } = await response.json();
        if (!controller.signal.aborted) {
          setVerificationStatus(
            config.emailOtpEnabled ? "enabled" : "disabled",
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setVerificationStatus("unavailable");
      });
    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown(cooldown - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  async function sendCode() {
    if (!canChangeEmail || !isChanged || action || (needsCode && cooldown > 0))
      return;
    setAction("send");
    setError("");
    try {
      const result = await authClient.emailOtp.requestEmailChange({
        newEmail,
        fetchOptions,
      });
      if (result.error) {
        setError(formatAuthError(result.error));
        return;
      }
      setRequestedEmail(newEmail);
      setOtp("");
      setCooldown(60);
    } catch {
      setError("暂时无法发送验证码，请稍后再试。");
    } finally {
      setAction(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!needsCode) {
      await sendCode();
      return;
    }
    if (!canChangeEmail || !codeIsComplete || action) return;
    setAction("save");
    setError("");
    try {
      const result = await authClient.emailOtp.changeEmail({
        newEmail,
        otp,
        fetchOptions,
      });
      if (result.error) {
        setError(formatAuthError(result.error));
        return;
      }
      await refetch();
      setDraft(newEmail);
      setRequestedEmail("");
      setOtp("");
      toast.success("邮箱已更新。");
    } catch {
      setError("邮箱暂时无法保存，请稍后再试。");
    } finally {
      setAction(null);
    }
  }

  function keepInputFocus(event: MouseEvent<HTMLButtonElement>) {
    // Keep keyboard dismissal from moving the button before the click.
    const focused = document.activeElement;
    if (
      focused instanceof HTMLInputElement &&
      event.currentTarget.form?.contains(focused)
    ) {
      event.preventDefault();
    }
  }

  const verificationMessage = verificationMessages[verificationStatus];

  return (
    <form className="settings-section-group" onSubmit={submit}>
      <div className="settings-card-group">
        <div className="settings-row">
          <label className="field w-full">
            邮箱
            <input
              name="email"
              type="email"
              autoComplete="email"
              required
              value={draft}
              readOnly={!canChangeEmail}
              disabled={Boolean(action)}
              onChange={(event) => {
                setDraft(event.target.value);
                setOtp("");
                setError("");
              }}
            />
          </label>
        </div>
        {needsCode && (
          <div className="settings-row">
            <label className="field w-full">
              新邮箱验证码
              <input
                name="otp"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                value={otp}
                disabled={Boolean(action)}
                onChange={(event) => {
                  setOtp(event.target.value.replace(/\D/g, "").slice(0, 6));
                  setError("");
                }}
              />
            </label>
          </div>
        )}
      </div>
      {verificationMessage && (
        <p className="settings-group-desc" role="status">
          {verificationMessage}
        </p>
      )}
      {needsCode && (
        <p className="settings-group-desc" role="status">
          请查收新邮箱的 6 位验证码，5 分钟内有效。
        </p>
      )}
      {error && (
        <p className="danger-text" role="alert">
          {error}
        </p>
      )}
      {canChangeEmail && (
        <div className="settings-actions-row">
          {needsCode && (
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(action) || cooldown > 0}
              onMouseDown={keepInputFocus}
              onClick={() => void sendCode()}
            >
              {cooldown > 0 ? `${cooldown} 秒后重发` : "重新发送"}
            </Button>
          )}
          <Button
            type="submit"
            disabled={
              !isChanged || Boolean(action) || (needsCode && !codeIsComplete)
            }
            onMouseDown={keepInputFocus}
          >
            {action === "send"
              ? "发送中…"
              : action === "save"
                ? "保存中…"
                : needsCode
                  ? "保存邮箱"
                  : "发送验证码"}
          </Button>
        </div>
      )}
    </form>
  );
}

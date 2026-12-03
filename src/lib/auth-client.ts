"use client";
import { createAuthClient } from "better-auth/react";
import { emailOTPClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  plugins: [emailOTPClient()],
});

export function formatAuthError(error: {
  status?: number;
  code?: string;
  message?: string;
}): string {
  if (error.status === 429) {
    return error.code === "ACCOUNT_TEMPORARILY_LOCKED"
      ? "该账号登录失败次数过多，请 15 分钟后再试。"
      : "操作太频繁，请稍后再试。";
  }
  switch (error.code) {
    case "INVALID_EMAIL_OR_PASSWORD":
      return "邮箱或密码不正确。";
    case "INVALID_EMAIL":
      return "请输入有效的邮箱地址。";
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
      return "邮箱已经注册，可以直接登录。";
    case "EMAIL_NOT_VERIFIED":
      return "邮箱尚未验证，已为你发送 6 位验证码。";
    case "INVALID_OTP":
      return "验证码不正确，请检查后重试。";
    case "OTP_EXPIRED":
      return "验证码已过期，请重新发送。";
    case "TOO_MANY_ATTEMPTS":
      return "验证码尝试次数过多，请重新获取。";
    case "PASSWORD_TOO_WEAK":
      return "密码过于简单，请避免使用常见弱密码或与邮箱相同的密码。";
    case "MISSING_RESPONSE":
    case "VERIFICATION_FAILED":
      return "请先完成人机验证后再试。";
    default:
      return error.message ?? "暂时无法完成操作，请重试。";
  }
}

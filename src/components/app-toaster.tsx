"use client";

import { Toaster } from "sonner";
import { useAppearance } from "@/lib/theme";

export function AppToaster() {
  const { theme } = useAppearance();

  return (
    <Toaster
      className="app-toaster"
      position="top-right"
      theme={theme}
      offset={{
        top: "calc(24px + env(safe-area-inset-top, 0px))",
        right: "calc(24px + env(safe-area-inset-right, 0px))",
      }}
      mobileOffset={{
        top: "calc(12px + env(safe-area-inset-top, 0px))",
        right: "calc(12px + env(safe-area-inset-right, 0px))",
        left: "calc(12px + env(safe-area-inset-left, 0px))",
      }}
      richColors
      closeButton
      containerAriaLabel="消息通知"
      toastOptions={{ closeButtonAriaLabel: "关闭通知" }}
    />
  );
}

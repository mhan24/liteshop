"use client";

import { useEffect, useRef, useState } from "react";
import { getThemePreference, subscribeTheme } from "@/lib/theme";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string;
      remove: (id: string) => void;
    };
  }
}

const SCRIPT_SRC_BASE = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
/** 从挂载到拿到 token 的总预算：覆盖「脚本加载 + render + challenge 网络往返」。
 *  render 成功但 challenge 的 iframe 被网络阻断时不会收到任何回调，
 *  必须靠这个总预算兜底判不可用。 */
const SOLVE_TIMEOUT_MS = 15_000;

/** Turnstile 常见错误码的中文提示（其余展示原始码） */
const ERROR_HINTS: Record<string, string> = {
  "110200": "域名未加入该 Site Key 的允许列表，请到 Cloudflare Turnstile 设置检查主机名",
  "600000": "人机验证未通过，请重试",
};

/**
 * Cloudflare Turnstile 显式渲染组件。
 * - 验证凭据随当前实例提交；父表单在站点密钥更换或提交后重新挂载实例
 * - 脚本加载失败 / 渲染超时 / 挑战错误 → 显示可读提示与「重试」按钮
 *   （常见原因：访客网络到 challenges.cloudflare.com 不稳定；Site Key 未包含当前域名）
 * - 重试用 cache-bust 重新插入脚本：旧脚本可能"加载完成"但内容无效
 *   （网络劫持/响应为空），此时 window.turnstile 不存在且 load 事件不会再触发，
 *   复用旧 script 节点会导致重试死锁
 * - 提交失败后 token 已被消费：父级可通过变更 key 强制重新挂载
 */
export function TurnstileWidget({ siteKey }: { siteKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<{ token: string } | { error: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let renderedTheme: ReturnType<typeof getThemePreference> | null = null;
    let widgetId: string | null = null;
    let script: HTMLScriptElement | undefined;

    const fail = (text: string) => {
      if (cancelled) return;
      cancelled = true;
      window.clearTimeout(timer);
      setResult({ error: text });
    };

    const timedOut = () => fail("人机验证超时无响应，请重试；多次失败请更换网络或联系客服");
    let timer = window.setTimeout(timedOut, SOLVE_TIMEOUT_MS);

    const render = () => {
      if (cancelled || !ref.current) return;
      if (!window.turnstile) {
        // 脚本"加载完成"但 API 未定义：内容被劫持/响应为空
        fail("人机验证响应异常，请重试或更换网络环境");
        return;
      }
      if (widgetId !== null) return;
      try {
        renderedTheme = getThemePreference();
        widgetId = window.turnstile.render(ref.current, {
          sitekey: siteKey,
          theme: renderedTheme === "system" ? "auto" : renderedTheme,
          callback: (token: string) => {
            if (cancelled) return;
            window.clearTimeout(timer);
            setResult({ token });
          },
          "expired-callback": () => {
            if (cancelled) return;
            setResult(null);
            window.clearTimeout(timer);
            timer = window.setTimeout(timedOut, SOLVE_TIMEOUT_MS);
          },
          "error-callback": (code?: string) => {
            const hint = code?.startsWith("300") ? "人机验证执行出错，请重试" : code && ERROR_HINTS[code];
            fail(hint || `人机验证出错${code ? `（代码 ${code}）` : ""}，请重试`);
            return true;
          },
        });
      } catch {
        fail("人机验证初始化失败，请重试");
      }
    };

    if (window.turnstile) {
      render();
    } else {
      // 每次尝试都新建脚本节点（cache-bust）：复用已"完成"的旧节点会收不到 load 事件
      script = document.createElement("script");
      script.src = `${SCRIPT_SRC_BASE}&r=${Date.now()}-${attempt}`;
      script.async = true;
      script.onload = render;
      script.onerror = () => fail("无法连接人机验证服务，请检查网络后重试");
      document.head.appendChild(script);
    }

    const unsubscribe = subscribeTheme(() => {
      if (cancelled || widgetId === null || renderedTheme === getThemePreference()) return;
      // 更换主题需要创建新的验证实例，旧 token 和迟到的回调均不再属于当前表单。
      cancelled = true;
      setResult(null);
      setAttempt((value) => value + 1);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      window.clearTimeout(timer);
      if (script) {
        script.onload = script.onerror = null;
        if (!window.turnstile) script.remove();
      }
      if (widgetId !== null) {
        window.turnstile?.remove(widgetId);
        widgetId = null;
      }
    };
  }, [siteKey, attempt]);

  return (
    <div>
      <input type="hidden" name="cfToken" value={result && "token" in result ? result.token : ""} />
      {result && "error" in result ? (
        <div className="rounded-sm border border-tint-red-fg/25 bg-tint-red px-3 py-2.5 text-sm text-tint-red-fg">
          {result.error}
          <button
            type="button"
            onClick={() => { setResult(null); setAttempt((a) => a + 1); }}
            className="ml-2 inline-flex items-center gap-1 font-medium underline underline-offset-4"
          >
            重试
          </button>
        </div>
      ) : (
        <>
          <div ref={ref} className="min-h-[65px]" />
          {!result && <p className="mt-1 text-xs text-muted">人机验证加载中…</p>}
        </>
      )}
    </div>
  );
}

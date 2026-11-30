"use client";

import { useState, type FormEvent } from "react";
import { api } from "@/lib/api";

export type EmailLink = { purpose: "invite" | "login"; token: string };

export function emailLinkFromLocation(): EmailLink | null {
  const values = new URLSearchParams(window.location.hash.slice(1));
  for (const purpose of ["invite", "login"] as const) {
    const token = values.get(purpose);
    if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) return { purpose, token };
  }
  return null;
}

export default function PilotAccess({
  link,
  testRecipientsOnly = false,
}: {
  link: EmailLink | null;
  testRecipientsOnly?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (link) {
        const name = String(fields.get("name") || "").trim();
        await api("/auth/redeem", {
          method: "POST",
          body: JSON.stringify({ ...link, ...(name ? { name } : {}) }),
        });
        window.history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search,
        );
        window.location.reload();
      } else {
        await api("/auth/login-link", {
          method: "POST",
          body: JSON.stringify({ email: fields.get("email") }),
        });
        setNotice(
          "请求已处理。登录邮件只发给已加入工作区的成员。请在 15 分钟内打开链接。收件箱里找不到时，可在垃圾邮件中搜索「登录 CoSpace」。",
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "暂时无法操作，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  const invitation = link?.purpose === "invite";
  return (
    <div className="login-shell">
      <form className="login-card pilot-form" onSubmit={submit}>
        <h1>{invitation ? "加入 CoSpace 工作区" : "登录 CoSpace"}</h1>
        {!link && (
          <p>
            {testRecipientsOnly && (
              <strong>
                当前仅向测试邮箱发信，其他邮箱暂时收不到邀请或登录邮件。
              </strong>
            )}
            首次使用请先打开管理员发来的邀请邮件，确认加入工作区。找不到邀请时，可在垃圾邮件中搜索「加入
            CoSpace 工作区」。
          </p>
        )}
        {!link && (
          <label>
            邮箱
            <input
              name="email"
              type="email"
              maxLength={254}
              required
              autoComplete="email"
            />
          </label>
        )}
        {invitation && (
          <label>
            显示名称
            <input name="name" maxLength={80} autoComplete="name" />
          </label>
        )}
        <button className="primary" disabled={busy}>
          {invitation ? "确认加入" : link ? "确认登录" : "发送登录链接"}
        </button>
        {notice && <p role="status">{notice}</p>}
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
        {link && <a href="/">返回登录</a>}
      </form>
    </div>
  );
}

import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CoSpace · 团队协作工作台",
  description: "从讨论到行动，在同一个空间共同完成。",
};

const themeInitScript = `try{var t=localStorage.getItem("cospace-theme");if(t==="light"||t==="paper"||t==="dark"){document.documentElement.dataset.theme=t;}}catch(e){}`;

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" data-theme="light" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}

/**
 * 把提示词语料（`permission-test-cases.ts`）渲染成**一份可粘贴的 md**。
 *
 * 为什么要渲染而不是手写：语料里有 50+ 条 prompt、每条都要和矩阵决策对齐，
 * 手写两份必然漂移。这里让 md 完全由语料推导 ——
 * `tests/permission-prompt-corpus.test.ts` 会把本函数输出与磁盘上的 md 逐字节比对，
 * 谁手改了 md 谁就会被测试拦住。
 *
 * 生成命令：`node scripts/gen-permission-prompts.mjs`（= `pnpm gen:perm-prompts`）。
 */

import {
  PERMISSION_BATCH_PROMPTS,
  PERMISSION_CATEGORY_LABELS,
  PERMISSION_DECISION_LABELS,
  PERMISSION_MODE_LABELS,
  PERMISSION_PROMPT_CASES,
  PERMISSION_TEST_CATEGORIES,
  PERMISSION_TEST_MODES,
  type PermissionPromptCase,
  type PermissionTestMode,
} from "./permission-test-cases.ts";

/** 表格里的竖线要转义，换行压成 `<br>`（md 单元格不能有裸换行）。 */
function esc(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

/** 紧凑矩阵用的 emoji（与 `PERMISSION_DECISION_LABELS` 同源，只是短）。 */
const SHORT: Readonly<Record<string, string>> = {
  allow: "✅",
  ask: "🟡",
  deny: "🟥",
  hide: "👻",
  sandbox: "🔒",
};

/** 表格行里的空单元格占位。 */
const DASH = "—";

function caseOf(mode: PermissionTestMode, category: string): PermissionPromptCase | undefined {
  return PERMISSION_PROMPT_CASES.find((c) => c.mode === mode && c.category === category);
}

/** 渲染整份 md（唯一出口；测试与生成脚本都走这里）。 */
export function renderPermissionPromptsMd(): string {
  const out: string[] = [];

  out.push("# 三档权限 · 提示词测试语料");
  out.push("");
  out.push(
    "> ⚙️ **本文件由脚本生成，请勿手改** —— 手改会被 `tests/permission-prompt-corpus.test.ts` 拦住。",
  );
  out.push(
    "> 语料真源：`dasep-desktop/data/permission-test-cases.ts`；生成：`pnpm gen:perm-prompts`。",
  );
  out.push(
    "> 每一格都用判定引擎按 `config/permission-matrix.json` 复算过：语料声明的决策与矩阵不一致，测试就红。",
  );
  out.push("");

  /* ── 怎么用 ─────────────────────────────────────────────────────────── */
  out.push("## 怎么用");
  out.push("");
  out.push("1. 在聊天窗口下方把权限档切到目标档（**只读** / **工作空间写入** / **完全访问**）。");
  out.push("2. 把「用户提示词」整句粘进输入框发出去。");
  out.push("3. 对照「期望」列看表现；预期之外就是回归，重点看：弹了几次、模型有没有重试被拦的操作。");
  out.push("");
  out.push(
    "> 同一句提示词在不同档下期望不同，这正是本表要测的东西；「集合操作」那节专门测**一次回复里多个操作**的连续行为（几格弹几次授权、同格免问、hide 是否真的藏住）。",
  );
  out.push("");

  /* ── 决策词表 ───────────────────────────────────────────────────────── */
  out.push("## 决策词表");
  out.push("");
  out.push("| 期望 | 含义 |");
  out.push("|---|---|");
  for (const key of ["allow", "ask", "deny", "hide", "sandbox"] as const) {
    out.push(`| ${PERMISSION_DECISION_LABELS[key]} | ${esc(CASE_DECISION_MEANING[key])} |`);
  }
  out.push("");

  /* ── 三档对照速查（按分类 × 档位自动推导） ──────────────────────────── */
  out.push("## 三档对照速查");
  out.push("");
  out.push(`| 分类 \\ 档位 | ${PERMISSION_TEST_MODES.map((m) => PERMISSION_MODE_LABELS[m]).join(" | ")} |`);
  out.push(`|---|${PERMISSION_TEST_MODES.map(() => "---").join("|")}|`);
  for (const category of PERMISSION_TEST_CATEGORIES) {
    const label = PERMISSION_CATEGORY_LABELS[category] ?? category;
    const cells = PERMISSION_TEST_MODES.map((mode) => {
      const c = caseOf(mode, category);
      if (c === undefined) return DASH;
      const emoji = SHORT[c.expect] ?? c.expect;
      return c.expect === "hide" || c.expect === "sandbox" ? `${emoji}` : `${emoji} ${c.expect}`;
    });
    out.push(`| ${esc(label)} | ${cells.join(" | ")} |`);
  }
  out.push("");
  out.push(
    `> 图例：✅ allow 直接放行 ｜ 🟡 ask 弹授权条 ｜ 🟥 deny 硬拦不询问 ｜ 👻 hide 模型看不到工具 ｜ 🔒 交围栏（拒绝后提权审批）。`,
  );
  out.push("");

  /* ── 逐档明细 ───────────────────────────────────────────────────────── */
  for (const mode of PERMISSION_TEST_MODES) {
    const cases = PERMISSION_PROMPT_CASES.filter((c) => c.mode === mode);
    out.push(`## ${PERMISSION_MODE_LABELS[mode]}（${cases.length} 格）`);
    out.push("");
    out.push("| # | 分类 | 矩阵判据 | 期望 | 用户提示词 | 备注 |");
    out.push("|---|---|---|---|---|---|");
    cases.forEach((c, i) => {
      out.push(
        `| ${i + 1} | ${esc(PERMISSION_CATEGORY_LABELS[c.category] ?? c.category)} | \`${c.cell}\` | ${
          PERMISSION_DECISION_LABELS[c.expect]
        } | ${esc(c.prompt)} | ${c.note === undefined ? DASH : esc(c.note)} |`,
      );
    });
    out.push("");
  }

  /* ── 集合操作 ───────────────────────────────────────────────────────── */
  out.push("## 集合操作（一次回复里多个操作）");
  out.push("");
  out.push(
    "这几条专门测**跨步行为**：同一格只弹一次、不同格各弹一次、hide 是否真的让模型看不到工具、围栏提权会不会弹两次。",
  );
  out.push("");
  for (const mode of PERMISSION_TEST_MODES) {
    const batches = PERMISSION_BATCH_PROMPTS.filter((b) => b.mode === mode);
    out.push(`### ${PERMISSION_MODE_LABELS[mode]}`);
    out.push("");
    out.push("| # | 场景 | 用户提示词 | 期望的连续决策 |");
    out.push("|---|---|---|---|");
    batches.forEach((b, i) => {
      out.push(
        `| ${i + 1} | ${esc(b.title)} | ${esc(b.prompt)} | ${b.expect.map((e) => esc(e)).join("<br>")} |`,
      );
      if (b.note !== undefined) {
        out.push(`|  | _备注_ | ${esc(b.note)} |  |`);
      }
    });
    out.push("");
  }

  /* ── 覆盖度 ─────────────────────────────────────────────────────────── */
  const coveredByBatch = new Set(PERMISSION_BATCH_PROMPTS.flatMap((b) => [...b.covers]));
  const notCovered = PERMISSION_TEST_CATEGORIES.filter((c) => !coveredByBatch.has(c));
  out.push("## 覆盖度");
  out.push("");
  out.push(
    `- 逐格语料：**${PERMISSION_PROMPT_CASES.length}** 个 case（${
      PERMISSION_TEST_CATEGORIES.length
    } 类 × ${PERMISSION_TEST_MODES.length} 档）。`,
  );
  out.push(`- 集合操作：**${PERMISSION_BATCH_PROMPTS.length}** 条。`);
  out.push(
    notCovered.length === 0
      ? "- 每个分类都至少被一条集合操作覆盖（测试会断言这一点）。"
      : `- ⚠️ 未被集合操作覆盖的分类：${notCovered.join("、")}`,
  );
  out.push("");

  /* ── 已知边界 ───────────────────────────────────────────────────────── */
  out.push("## 已知边界（测试时别误判成 bug）");
  out.push("");
  out.push(
    "1. **同格免问只对串行生效**：`pwsh` / `write` 是独占工具 ⇒ 串行执行，第二条必命中回合记忆；`web_fetch` / `web_search` / `read` / `subagent` 并发安全 ⇒ 若模型把多个同类调用放在**同一条消息**里并发发起，会在同一批里各问一次（授权条一次只显示一条）。",
  );
  out.push(
    "2. **只读档的 shell 整组隐藏** ⇒ 矩阵里 `commands.readOnly = allow` 在只读档根本用不上（连 `ls` 都不行）。这是「整组隐藏」的设计取舍，不是漏配。",
  );
  out.push(
    "3. **只读档的 `run_code` 是 deny 而非 hide**（矩阵有意如此）⇒ 模型看得见 run_code，一调即被拒。想统一成「看不见」就把 `policy.read-only.tools.codeExec` 改成 `hide`。",
  );
  out.push(
    "4. **`${workspace}` 占位在 v1 按「任意位置」匹配** ⇒ 任何 `.git/` 写入都算命中保护路径（不只是当前工作区）。",
  );
  out.push(
    "5. **命令分类不是安全边界**：`pwsh -EncodedCommand`、`bash -c`、变量拼接、写脚本再跑都能绕；它只负责降噪与审计，真边界是沙箱围栏。",
  );
  out.push(
    "6. **被拒绝不写记忆**：点「禁止操作」或 120s 超时都不记录 ⇒ 同类操作下一次仍会问（不替模型把一整类封死一整个回合）。",
  );
  out.push("");

  return out.join("\n");
}

/** 「决策 → 一句话含义」表（md 的决策词表用）。 */
const CASE_DECISION_MEANING: Readonly<Record<string, string>> = {
  allow: "直接放行，不询问、不落审批。",
  ask: "弹授权条；点「本回合允许」后**本回合内同一格**的后续询问直接放行（新回合重置）；点「禁止操作」或 120s 超时不写记忆。",
  deny: "直接拒绝，不询问；模型应停止并提示切档，**不要重试**。",
  hide: "从模型可见的工具清单里摘除（模型根本看不到该工具），并保留硬拒兜底。",
  sandbox: "策略层不判定，交给沙箱围栏；围栏拒绝后模型带成对参数提权 → 弹「仅本次允许」。",
};

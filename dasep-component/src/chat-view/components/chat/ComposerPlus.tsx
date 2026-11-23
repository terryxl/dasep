import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionChatMode, PromptRecord } from "@dasep-ai/common";
import { createRpcClient, ICONS, systemIcon, useWorkspace } from '@dasep-ai/component'
import { getDefaultLogger, registry, formatViewRef, splitViewHit, type LocatedView } from "@dasep-ai/common"
import type { SkillEntry } from "../../services/types.ts";
import { useBusinessForms } from "../../hooks/useBusinessForms.ts";
import { pickFilesNative } from "../../lib/nativeFilePicker.ts";
import home from "../../styles/home.module.scss";
import slashStyles from "../../styles/slash-menu.module.scss";
import atStyles from "../../styles/at-menu.module.scss";
import { PanelNote } from "./MentionPanel";

const log = getDefaultLogger("dasep-ui.composer-plus");

/** 子浮层种类：模式 / 技能 / 提示词 / 业务系统。共用一套「贴主菜单行右侧、底边对齐行底边、向上展开」的定位与收起逻辑。 */
type SubKind = "mode" | "skill" | "prompt" | "business";

/** 业务系统模块的前端 refSource id（由 dasep-business/frontend/index.ts 注册）——
 *  module 关闭时 bundle 不加载、refSource 不注入，此项就不渲染（与 `#` 候选源同口径）。 */
const BUSINESS_REF_SOURCE = "dasep.business.reflect";

/** 基础菜单项；业务系统项按模块开关动态追加（见组件内 items）。 */
const BASE_ITEMS: { kind: SubKind; icon: string; label: string }[] = [
  { kind: "mode", icon: "pencil", label: "模式" },
  { kind: "skill", icon: "bolt", label: "技能" },
  { kind: "prompt", icon: "book", label: "提示词" },
];

/** 业务系统 refSource 是否已注入（= dasep.business 模块已开启并装配）。 */
const hasBusiness = () => registry.refSources().some((s) => s.id === BUSINESS_REF_SOURCE);

/**
 * 「模式」子菜单的两项（一行一项）。
 *
 * `tip` 是悬停提示：用一句话讲清「这个模式到底给不给工具、要不要授权」——
 * 用户在这里做的是**能力开关**的决定，措辞不能含糊（「仅聊天」最容易让人以为只是换了个话术）。
 */
const CHAT_MODE_ITEMS: { id: SessionChatMode; icon: string; label: string; tip: string }[] = [
  {
    id: "chat",
    icon: "chat",
    label: "仅聊天",
    tip: "只对话：不调用任何工具，不读写文件、不执行命令、不查询业务表，也不会弹出授权确认。",
  },
  {
    id: "task",
    icon: "bolt",
    label: "任务模式",
    tip: "可以使用工具完成任务（读写文件、执行命令、查询业务表单等），权限由下方「授权」档位控制。",
  },
];

/** 模式的中文短名（工具条 / 弹层右侧显示）。 */
const MODE_SHORT: Record<SessionChatMode, string> = { chat: "聊天", task: "任务" };

/** 聊天窗口加号工具 + 弹出层（上传文件或图片 / 模式 / 技能 / 提示词）。
 *  弹层用 Portal 挂到 body 并 fixed 定位，绕开 .composer 的 overflow:hidden 裁剪。
 *
 *  2026-11-23 定稿：三类子浮层统一「贴主菜单行右侧、底边与行底边齐平、向上展开」。
 *  技能/提示词的**行**套 slash 菜单同款样式（/名 + 描述 + 标签），
 *  数据由本组件惰性拉（不依赖 slash 目录的懒加载状态）。 */
export default function ComposerPlus({
  onPickFiles,
  chatMode = "task",
  onChatModeChange,
  sessionId,
  onInsertSkill,
  onInsertPrompt,
  onInsertForm,
  onLocateView,
}: {
  /** 选好文件/图片后回调（交给上层暂存为待发送附件）。缺省时不显示「上传」项。 */
  onPickFiles?: (files: File[]) => void;
  /** 当前会话模式（仅聊天 / 任务）；模式子菜单用它打勾、行尾显示短名。 */
  chatMode?: SessionChatMode;
  /** 选模式回调；缺省时「模式」行只显示当前值、不展开子菜单（理论上不会缺）。 */
  onChatModeChange?: (mode: SessionChatMode) => void;
  /** 当前会话 id：技能列表按会话拉取。 */
  sessionId?: string;
  /** 点技能项：把 `/技能名 ` 引用插进输入框（与 `/` slash 菜单同语义）。 */
  onInsertSkill?: (name: string) => void;
  /** 点提示词项：登记 name→正文 + 把 `/名称 ` 引用插进输入框（发送时展开成 <prompt> 块）。 */
  onInsertPrompt?: (name: string, content: string) => void;
  /** 点业务系统表单项：把 `#"表单名" ` 引用插进输入框（与 `#` 弹层同语义）。 */
  onInsertForm?: (refText: string) => void;
  /** 业务系统行尾「数据引用」：跳全域数映对应表单页；不传则不渲染该图标（与 HashMenu 一致）。 */
  onLocateView?: (hit: LocatedView) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 当前展开的子浮层（跟着被悬停的那一行定位）：三行共用，切到别的行会立即换掉。
   *  2026-11-23 定稿：浮层**底边与被悬停行的底边齐平**（两个底边框对齐），内容向上展开；
   *  maxHeight 钳制到视口顶部，保证长列表完整可见。 */
  const [sub, setSub] = useState<{ kind: SubKind; bottom: number; left: number; maxHeight: number; width: number } | null>(null);
  /** 收起子菜单的延时句柄：鼠标从主菜单行移进子菜单时要取消它，否则一路进不去。 */
  const subCloseTimer = useRef<number | null>(null);
  // 系统文件选择器的「起始目录」= 当前工作空间（会话级指针）；未选则回落到「默认工作空间」，
  // 两者都没有时不传（由对话框用系统默认目录）。useWorkspace 是模块级单例，重复订阅无副作用。
  const { currentPath, defaultPath: defaultWorkspace } = useWorkspace();
  const rpc = useMemo(() => createRpcClient(), []);

  /** 技能/提示词列表：hover 才拉一次，不进首屏；拉失败降级为空列表，不拖垮菜单。 */
  const loaded = useRef<Record<SubKind, boolean>>({ mode: false, skill: false, prompt: false, business: false });
  const [skills, setSkills] = useState<readonly SkillEntry[]>([]);
  const [prompts, setPrompts] = useState<readonly PromptRecord[]>([]);
  /** 技能/提示词浮层的过滤关键字（按名称 + 描述匹配）。切换子浮层时重置。 */
  const [filter, setFilter] = useState("");
  /** 业务系统表单：复用 `#` 弹层同一套 source loader（带模块级缓存 + formRefs 登记），
   *  仅在业务系统子浮层展开时激活；过滤关键字直接作为检索词传给 source.search。 */
  const business = useBusinessForms(sub?.kind === "business", filter);

  const loadSubData = (kind: SubKind) => {
    if (loaded.current[kind]) return;
    loaded.current[kind] = true;
    if (kind === "skill") {
      // 注意：不能依赖 Composer 的 slash 目录——它只在输入 `/` 时才加载（active=slash!==null），
      // 平时 + 菜单拉到的 groups 是空的（曾显示「没有匹配的命令」）。这里按会话独立拉一份。
      void rpc.listSkills(sessionId ?? "").then(setSkills).catch((err: unknown) => {
        log.warn("加载技能列表失败（仅降级为空）", { op: "read", where: "components/chat/ComposerPlus.tsx#loadSubData", fields: { error: String(err) } });
      });
    } else if (kind === "prompt") {
      // 与 slash 提示词组同口径：只收 state=approved 且 enabled 且有正文的可用模板。
      void rpc.listPrompts()
        .then((rows) => setPrompts(rows.filter((p) => p.state === "approved" && p.enabled !== false && p.content !== "")))
        .catch((err: unknown) => {
          log.warn("加载提示词列表失败（仅降级为空）", { op: "read", where: "components/chat/ComposerPlus.tsx#loadSubData", fields: { error: String(err) } });
        });
    }
  };

  /** 按关键字过滤：名称 / 描述 命中即可（大小写不敏感），提示词额外匹配分类。 */
  const q = filter.trim().toLowerCase();
  const filteredSkills = q
    ? skills.filter((it) => `${it.name} ${it.description} ${it.whenToUse ?? ""}`.toLowerCase().includes(q))
    : skills;
  const filteredPrompts = q
    ? prompts.filter((p) => `${p.name} ${p.description} ${p.category ?? ""}`.toLowerCase().includes(q))
    : prompts;

  /** 过滤框：只在技能/提示词浮层显示，sticky 钉在顶部。 */
  const filterBox = (placeholder: string) => (
    <div className={home.plusFilter}>
      {ICONS["search"] ?? ICONS["book"]}
      <input
        autoFocus
        value={filter}
        placeholder={placeholder}
        onChange={(e) => setFilter(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      />
    </div>
  );

  // 打开期间：点击外部 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (btnRef.current && !btnRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setSub(null);
      }
    };
    document.addEventListener("click", onDoc);
    window.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      window.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      setSub(null);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top, left: r.left });
    setOpen(true);
  };

  /** 打开子浮层：定位到被悬停那一行的右侧，**底边与该行底边齐平**，内容向上展开（右侧空间不足则翻到左侧）。 */
  const openSub = (kind: SubKind, row: HTMLElement) => {
    if (kind === "mode" && !onChatModeChange) return;
    if (subCloseTimer.current !== null) {
      window.clearTimeout(subCloseTimer.current);
      subCloseTimer.current = null;
    }
    const r = row.getBoundingClientRect();
    // 模式只有两项短文字，窄浮层即可；技能/提示词名较长，400px 才容纳得下「长名 + 描述 + 标签」。
    const width = kind === "mode" ? 200 : 400;
    const rightRoom = window.innerWidth - r.right;
    const left = rightRoom >= width + 6 ? r.right + 6 : r.left - width - 6;
    // 浮层底边 = 被悬停行底边（两个底边框对齐）。bottom 是 CSS 距视口底部的距离，故 = innerHeight - r.bottom。
    const bottom = Math.max(4, window.innerHeight - r.bottom);
    // 技能/提示词固定显示 5 行高度（行高 36px × 5 + 过滤框 ~35px），超出在内部滚动；
    // 模式两项不设固定高，按内容撑开即可。同时不超过视口剩余空间（留 12px）。
    const desired = kind === "mode" ? r.bottom - 12 : 5 * 36 + 35;
    const maxHeight = Math.max(80, Math.min(desired, r.bottom - 12));
    setFilter(""); // 切换子浮层时清空上一次的过滤
    setSub({ kind, bottom, left: Math.max(8, left), maxHeight, width });
    loadSubData(kind);
  };

  /** 延时收起子菜单（给鼠标从主菜单行挪到子菜单留出时间）。 */
  const scheduleCloseSub = () => {
    if (subCloseTimer.current !== null) window.clearTimeout(subCloseTimer.current);
    subCloseTimer.current = window.setTimeout(() => {
      subCloseTimer.current = null;
      setSub(null);
    }, 160);
  };

  /** 悬停其它行 → 立刻收起子菜单（不留一份挡在旁边的浮层）。 */
  const closeSubNow = () => {
    if (subCloseTimer.current !== null) {
      window.clearTimeout(subCloseTimer.current);
      subCloseTimer.current = null;
    }
    setSub(null);
  };

  // 组件卸载 / 弹层关闭时清掉未触发的定时器，避免对已卸载组件 setState。
  useEffect(() => {
    if (open) return;
    closeSubNow();
    return undefined;
  }, [open]);

  /**
   * 点「上传文件或图片」：先收弹层，再拉系统文件选择窗口。
   *
   * 桌面壳内走原生 dialog（`plugin:dialog|open`）——它会带上 `defaultPath`，把对话框
   * 起始目录定位到当前工作空间；浏览器环境（或缺 dialog 插件）回退到 `<input type=file>`
   * （该控件出于安全无法指定起始目录，属预期降级）。
   */
  const pickUpload = async () => {
    setOpen(false);
    if (!onPickFiles) return;
    const picked = await pickFilesNative(currentPath ?? defaultWorkspace);
    if (picked === undefined) {
      fileRef.current?.click();
      return;
    }
    if (picked.length > 0) onPickFiles(picked.map((p) => p.file));
  };

  return (
    <>
      <div
        className={home.toolPlus}
        id="plusTool"
        ref={btnRef}
        title="上传文件 · 模式 · 技能 · 提示词 · 业务系统"
        onClick={toggle}
      >
        {ICONS["plus"]}
      </div>
      {/* 浏览器回退用的隐藏文件控件：原生 dialog 不可用时才由 pickUpload 触发。 */}
      <input
        ref={fileRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) onPickFiles?.(files);
          e.target.value = ""; // 复位，允许再次选择同一文件
        }}
      />
      {open &&
        pos &&
        createPortal(
          <div
            className={home.plusPop}
            style={{ top: pos.top, left: pos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            {onPickFiles && (
              <>
                <div className={home.pi} onClick={() => void pickUpload()}>
                  {ICONS["upload"]}
                  上传文件或图片
                </div>
                <div className={home.piDivider} />
              </>
            )}
            {[...BASE_ITEMS, ...(hasBusiness() ? [{ kind: "business" as const, icon: "layers", label: "业务系统" }] : [])].map((it) => (
              <div
                className={home.pi}
                key={it.kind}
                title={
                  it.kind === "mode"
                    ? "选择本会话的模式：仅聊天（不调用任何工具）/ 任务模式（可用工具，按授权档位执行）"
                    : it.kind === "skill"
                      ? "本会话可用技能，点击插入 /技能名 引用"
                      : it.kind === "prompt"
                        ? "可用提示词模板，点击插入 /名称 引用（发送时展开正文）"
                        : "可用业务系统表单，点击插入 #表单名 引用"
                }
                onMouseEnter={(e) => openSub(it.kind, e.currentTarget)}
                onMouseLeave={scheduleCloseSub}
              >
                {ICONS[it.icon]}
                {it.label}
                {it.kind === "mode" && <span className={home.piVal}>{MODE_SHORT[chatMode]}</span>}
                <span className={home.arr}>▸</span>
              </div>
            ))}
          </div>,
          document.body,
        )}
      {/* 子浮层：贴主菜单行右侧、底边与行底边齐平、向上展开（三种共用定位，独立 portal 避免被滚动容器裁剪）。
          鼠标在主菜单行与它之间移动时靠 scheduleCloseSub 的 160ms 宽限接住。 */}
      {open &&
        sub &&
        createPortal(
          <div
            className={home.plusSub}
            style={{
              bottom: sub.bottom,
              left: sub.left,
              width: sub.width,
              // 技能/提示词固定 5 行高度（有无数据都一致），模式按内容撑开；均不超视口顶部。
              ...(sub.kind === "mode"
                ? { maxHeight: sub.maxHeight }
                : { height: sub.maxHeight, minHeight: sub.maxHeight }),
              overflowY: "auto" as const,
              overflowX: "hidden" as const,
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseEnter={() => {
              if (subCloseTimer.current !== null) {
                window.clearTimeout(subCloseTimer.current);
                subCloseTimer.current = null;
              }
            }}
            onMouseLeave={scheduleCloseSub}
          >
            {sub.kind === "mode" &&
              CHAT_MODE_ITEMS.map((it) => (
                <div
                  className={chatMode === it.id ? `${home.pi} ${home.piActive}` : home.pi}
                  key={it.id}
                  title={it.tip}
                  onClick={() => {
                    onChatModeChange?.(it.id);
                    setSub(null);
                    setOpen(false);
                  }}
                >
                  {ICONS[it.icon]}
                  <span className={home.piLabel}>{it.label}</span>
                  {chatMode === it.id && <span className={home.piCheck}>✓</span>}
                </div>
              ))}
            {/* 技能：数据是本组件按会话独立拉的 rpc.listSkills（与 slash 同源但不依赖其懒加载状态）。 */}
            {sub.kind === "skill" && (
              <>
                {filterBox("过滤技能…")}
                {filteredSkills.length === 0 ? (
                  <PanelNote>{skills.length === 0 ? "暂无技能" : "无匹配技能"}</PanelNote>
                ) : (
                  filteredSkills.map((it) => (
                    <div
                      className={slashStyles.row}
                      key={it.name}
                      title={it.description || it.whenToUse || it.name}
                      onClick={() => {
                        onInsertSkill?.(it.name);
                        setSub(null);
                        setOpen(false);
                      }}
                    >
                      <span className={slashStyles.name}>/{it.name}</span>
                      <span className={slashStyles.desc}>{it.description}</span>
                      <span className={slashStyles.tagLocal}>本地</span>
                    </div>
                  ))
                )}
              </>
            )}
            {/* 提示词：rpc.listPrompts 过滤 approved+enabled+有正文；点选登记正文并插 /名称 引用。 */}
            {sub.kind === "prompt" && (
              <>
                {filterBox("过滤提示词…")}
                {filteredPrompts.length === 0 ? (
                  <PanelNote>{prompts.length === 0 ? "暂无提示词" : "无匹配提示词"}</PanelNote>
                ) : (
                  filteredPrompts.map((p) => (
                    <div
                      className={slashStyles.row}
                      key={p.name}
                      title={p.description || p.name}
                      onClick={() => {
                        onInsertPrompt?.(p.name, p.content);
                        setSub(null);
                        setOpen(false);
                      }}
                    >
                      <span className={slashStyles.name}>/{p.name}</span>
                      <span className={slashStyles.desc}>{p.description}</span>
                      <span className={slashStyles.tagLocal}>本地</span>
                    </div>
                  ))
                )}
              </>
            )}
            {/* 业务系统：复用 `#` 弹层的 useBusinessForms（模块级缓存 + formRefs 登记），仅在
                dasep.business 模块装配了 refSource 时才作为菜单项出现。行样式与过滤同技能/提示词。 */}
            {sub.kind === "business" && (
              <>
                {filterBox("过滤业务系统表单…")}
                {business.status === "loading" || business.status === "idle" ? (
                  <PanelNote>加载中…</PanelNote>
                ) : business.status === "error" ? (
                  <PanelNote>{business.error ?? "加载失败"}</PanelNote>
                ) : business.items.length === 0 ? (
                  <PanelNote>{filter.trim() === "" ? "暂无业务系统表单" : "无匹配表单"}</PanelNote>
                ) : (
                  business.items.map((hit) => {
                    const { name, path } = splitViewHit(hit);
                    return (
                      <div
                        className={atStyles.row}
                        key={`${hit.system.systemCode}:${hit.view.viewId}`}
                        title={`${name} ｜ ${path}`}
                        onClick={() => {
                          onInsertForm?.(formatViewRef(name));
                          setSub(null);
                          setOpen(false);
                        }}
                      >
                        {/* 与 `#` 弹层（HashMenu）同一套行：系统产品线图标 + 表单名 + 弱化归属。 */}
                        <span className={atStyles.rowIcon}>{systemIcon(hit.system.systemCode)}</span>
                        <span className={atStyles.name}>{name}</span>
                        <span className={atStyles.parent}>{path}</span>
                        {onLocateView !== undefined && (
                          <button
                            type="button"
                            className={atStyles.rowJump}
                            title="数据引用 · 到业务系统查看"
                            aria-label={`数据引用：到业务系统查看${name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onLocateView(hit);
                            }}
                          >
                            {ICONS["link"]}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

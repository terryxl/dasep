// 主页组件，原页面下方Composer输入框暂时注释掉
// 主页布局由 Overview + registry 注册的homeBlock模块组成
// import { useRef, useState } from "react";
import { lazy, Suspense } from "react";
import type { ComponentType } from "react";
import home from "@dasep-ai/component/chat-view/styles/home.module.scss";
// 主页输入框组件 import Composer from "@dasep-ai/component";
import { shell, useWorkspace } from "@dasep-ai/component";
import type { HomeBlockProps } from "@dasep-ai/common";
import Overview from "../components/Overview";
import { registry } from "../engine"

export const name = "left-home";

/** 左侧主页 + 动态加载registry注册的homeBlock模块 */
export default function Home({
  onOpenSettings,
  onOpenPage,
}: {
  onOpenSettings: (page?: string) => void;
  /** 首页块跳到壳内页面（`approvals` = 审批中心独立页…）；缺省时块内入口降级为不可点。 */
  onOpenPage?: (pageId: string) => void;
}) {
  // 读取当前默认工作空间信息，传给Overview概览组件
  const { defaultLabel } = useWorkspace();
  // 临时保留，onOpenSettings参数保留用于后续，规避noUnusedParameters校验
  void onOpenSettings;
  // 输入框相关代码 开始
  // const [text, setText] = useState("");
  // const inputRef = useRef<HTMLTextAreaElement>(null);
  //
  // const pickQuick = (value: string) => {
  //   setText(value);
  //   inputRef.current?.focus();
  // };
  // 输入框相关代码 结束
  return (
    <div className={shell.page}>
      <Overview wsName={defaultLabel} />
      {/* 遍历 registry 通过 registerHomeBlock 注册的模块，按order顺序渲染 */}
      {registry.homeBlocks().map((block) => {
        const Component = lazy(block.load as () => Promise<{ default: ComponentType<HomeBlockProps> }>);
        return (
          <Suspense key={block.id} fallback={null}>
            {/* 壳统一注入 onOpenPage：块内「打开 XX →」才点得动（此前是死元素） */}
            <Component onOpenPage={onOpenPage} />
          </Suspense>
        );
      })}
      {/* Composer输入框 开始
      <div className={`${home.homeMid} ${home.anim} ${home.anim3}`}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          onPickQuick={pickQuick}
          onOpenSettings={onOpenSettings}
        />
      </div>
      Composer输入框 结束*/}
      <footer className={home.pageFoot}>
        <span>
          <a onClick={(e) => e.preventDefault()}>隐私政策</a>{" "}
          <span className={home.sep}>·</span>{" "}
          <a onClick={(e) => e.preventDefault()}>用户协议</a>{" "}
          <span className={home.sep}>·</span>{" "}
          <a onClick={(e) => e.preventDefault()}>关于 DASEP</a>
        </span>
        <span>DASEP 智能AI工作台 · v0.1.0 · 版权所有</span>
      </footer>
    </div>
  );
}

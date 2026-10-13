import { memo } from "react";
import { useState } from "react";
import md from "./markdown.module.scss";

/** Markdown 图片：懒加载 + 点击放大 lightbox。
 *  - 加载成功：显示图片
 *  - 加载失败：不显示"图片加载失败"，退化为原始 URL 纯文本（与 FileLink 本地文件找不到时一致） */
function ImageBlock({ src, alt }: { src: string; alt: string }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [zoom, setZoom] = useState(false);

  if (state === "failed") {
    return (
      <span className={md.plainLinkText} title={src}>
        {alt || src}
      </span>
    );
  }

  return (
    <>
      <span className={md.imgFrame}>
        <img
          className={md.img}
          src={src}
          alt={alt || "图片"}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          onClick={() => state === "ready" && setZoom(true)}
        />
      </span>
      {zoom && (
        <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
          <img className={md.lightboxImg} src={src} alt={alt || "图片"} loading="lazy" decoding="async" />
          <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>
            ×
          </button>
        </div>
      )}
    </>
  );
}


const ImageBlockMemo = memo(ImageBlock);
export { ImageBlockMemo as ImageBlock };
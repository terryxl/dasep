/**
 * 浏览器 → DSH 文件上传传输层（与 RPC 同源，走 dshApiProxy 转发）。
 *
 * 端点契约见 vendor deepseek-harness：
 *   packages/client/file-upload/src/{protocol.ts,http-route.ts}
 *   POST /api/session/uploadFileBinary?sessionId=<id>&name=<filename>
 *   content-type: application/octet-stream，body = 文件原始字节流
 *   响应（JSON）：{ ok:true, value:{ receiptId, file } } | { ok:false, error:{...} }
 *
 * 必须在会话已存在后调用（冷会话返回 session/not-found）。返回的 receiptId 即
 * DSH prompt content part 里 `{ type:'file', receiptId }` 的引用键。
 */

import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger("dasep-ui.file-upload");

/** 一次成功上传的回执。 */
export interface UploadedFile {
  receiptId: string;
  name: string;
  size: number;
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把浏览器 File 以原始字节 POST 到 DSH 上传端点，返回 receiptId。
 * @throws 网络错误 / 非 2xx / 非法响应时抛中文错误（阻止本次发送）。
 */
export async function uploadFile(sessionId: string, file: File): Promise<UploadedFile> {
  // 相对路径与 rpc.ts 同款（去掉前导斜杠，对应当前同源 /api/*）。
  const route = "/api/session/uploadFileBinary".slice(1);
  const url = `${route}?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(file.name)}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
  } catch (e) {
    log.error("文件上传网络失败", {
      op: "upload",
      where: "services/fileUpload.ts#uploadFile",
      fields: { sessionId, name: file.name, error: e instanceof Error ? e.message : String(e) },
    });
    throw new Error("文件上传失败：网络错误");
  }

  if (!res.ok) {
    throw new Error(`文件上传失败：HTTP ${String(res.status)}`);
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("文件上传失败：响应解析错误");
  }

  if (
    !isRecord(data) ||
    data.ok !== true ||
    !isRecord(data.value) ||
    typeof data.value.receiptId !== "string"
  ) {
    const msg = isRecord(data) && isRecord(data.error) ? String(data.error.message ?? "") : "";
    throw new Error(msg ? `文件上传失败：${msg}` : "文件上传失败：非法响应");
  }

  const receiptId = data.value.receiptId
  log.info("文件上传成功", {
    op: "upload",
    where: "services/fileUpload.ts#uploadFile",
    fields: { sessionId, name: file.name, size: file.size, receiptId },
  })
  return { receiptId, name: file.name, size: file.size };
}

/** 临时目录（消费方：暂无 dasep 内部调用方；为 temp 域保留契约位） */
import { dirOf } from "./root.js";
/** 会话临时目录：~/.dasep\temp */
export function getTempRoot() {
    return dirOf('temp');
}
//# sourceMappingURL=temp.js.map
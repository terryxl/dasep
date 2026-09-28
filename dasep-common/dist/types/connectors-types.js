/** 适配器错误封装，连接器统一抛出异常 */
export class ConnectorError extends Error {
    vendor;
    action;
    code;
    constructor(vendor, action, code, message) {
        super(message);
        this.vendor = vendor;
        this.action = action;
        this.code = code;
        this.name = "ConnectorError";
    }
}
//# sourceMappingURL=connectors-types.js.map
import type {} from 'cordis';

declare module 'cordis' {
    export interface Events {
        "approval/asked": (payload: { id: string }) => void;
        "start": () => Promise<void>;
        "stop": () => Promise<void>;
        /**
         * dsh 事件
         * @param payload dsh原始报文
         */
        "dsh": (payload: Record<string, unknown>) => void;
    }
}
  
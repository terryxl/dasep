/**
 * `SchedulerModule` —— 通用定时器装配模块。
 *
 * 引入 `ScheduleModule.forRoot()`（提供 SchedulerRegistry）并导出 `SchedulerService`，
 * 业务模块经构造注入 `SchedulerService` 即可编程式注册定时任务。
 */
import { Module } from '@nestjs/common'
import { ScheduleModule } from '@nestjs/schedule'
import { SchedulerService } from './scheduler.service.ts'

@Module({
    imports: [ScheduleModule.forRoot()],
    providers: [SchedulerService],
    exports: [SchedulerService],
})
export class SchedulerModule {}

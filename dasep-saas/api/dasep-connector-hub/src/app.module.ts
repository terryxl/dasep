import { Module } from '@nestjs/common'
import { AppController } from './app.controller.ts'
import { AppService } from './app.service.ts'
import { WsHubModule } from './ws/ws-hub.module.ts'
import { SchedulerModule } from './scheduler/scheduler.module.ts'

@Module({
    imports: [WsHubModule, SchedulerModule],
    controllers: [AppController],
    providers: [AppService],
})
export class AppModule {}

import { Controller, Get } from '@nestjs/common'
import { AppService } from './app.service.ts'

@Controller()
export class AppController {
    constructor(private readonly appService: AppService) {}

    @Get('/health')
    health(): { status: string; service: string } {
        return this.appService.health()
    }
}

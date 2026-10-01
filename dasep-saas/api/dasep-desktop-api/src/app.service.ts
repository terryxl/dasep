import { Injectable } from '@nestjs/common';

@Injectable()
export class AppService {
  health() {
    return {
      service: 'dasep-desktop-api',
      status: 'ok',
      uptime: process.uptime(),
    };
  }
}

/**
 * `WsEndpointController` —— 取端点 API（加密 GET `/api/v1/ws/endpoint`）。
 *
 * 与客户端契约 `dasep-common` 对齐：GET、scope + Bearer（access_token）。
 * 控制器只声明 `/ws`；版本前缀 `api/v1` 由全局前缀注入（main.ts `API_PREFIX`，见 README）。
 * 鉴权：解析 `Authorization: Bearer <access_token>` → 校验登录态 → 解析 userId
 * （userId 由服务端解析，不信任客户端传参，防越权）。校验失败回 401。
 */
import { Controller, Get, Headers, Query, UnauthorizedException } from '@nestjs/common'
import type { GetWsEndpointRequestDto, GetWsEndpointResponseDto } from '@dasep/saas-common'
import { WsEndpointService } from './ws-endpoint.service.ts'

@Controller('ws')
export class WsEndpointController {
    constructor(private readonly svc: WsEndpointService) {}

    @Get('endpoint')
    async endpoint(
        @Headers('authorization') authorization: string | undefined,
        @Query() _query: GetWsEndpointRequestDto,
    ): Promise<GetWsEndpointResponseDto> {
        const accessToken = parseBearer(authorization)
        const userId = await this.svc.resolveUserId(accessToken)
        if (!userId) {
            throw new UnauthorizedException('无效的访问令牌')
        }
        return { endpoint: this.svc.issue(userId) }
    }
}

/** 解析 `Authorization: Bearer <token>`；无 / 非 Bearer 返回空串。 */
function parseBearer(authorization: string | undefined): string {
    if (!authorization) return ''
    const [scheme, token] = authorization.trim().split(/\s+/, 2)
    return scheme?.toLowerCase() === 'bearer' && token ? token : ''
}

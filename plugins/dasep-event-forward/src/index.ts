// import { Context, Schema } from 'cordis'

// export const name = 'dasep-event-forward'

// export interface Config {
//   dasep_base_url: string
//   dasep_service_token: string
//   request_timeout: number
//   batch_size: number
//   flush_interval_ms: number
// }

// export const Config = Schema.object({
//   dasep_base_url: Schema.string(),
//   dasep_service_token: Schema.string(),
//   request_timeout: Schema.natural().default(3000),
//   batch_size: Schema.natural().default(20),
//   flush_interval_ms: Schema.natural().default(1000)
// })

// export function apply(ctx: Context, config: Config) {
//   let buffer: any[] = []
//   // 批量上报函数
//   async function flush(){
//     if(buffer.length === 0) return
//     const copy = [...buffer]
//     buffer = []
//     try{
//       await fetch(`${config.dasep_base_url}/api/plugin/events`,{
//         method:'POST',
//         headers:{
//           'Authorization':`Bearer ${config.dasep_service_token}`,
//           'Content‑Type':'application/json'
//         },
//         body:JSON.stringify(copy),
//         signal:AbortSignal.timeout(config.request_timeout)
//       })
//     }catch(e){
//       console.error('[event‑forward] send error',e)
//     }
//   }
//   //定时器定时刷缓存
//   setInterval(flush, config.flush_interval_ms)

//   function pushEvent(type:string, payload:any){
//     buffer.push({type,payload,ts:Date.now()})
//     if(buffer.length >= config.batch_size) flush()
//   }

//   //订阅各类事件
//   ctx.on('session/create', s=> pushEvent('session/create',{sessionId:s.id, meta:s.meta}))
//   ctx.on('session/destroy', s=> pushEvent('session/destroy',{sessionId:s.id}))
//   ctx.on('skill/load', (evt)=> pushEvent('skill/load', evt))
//   ctx.on('tool/call', (evt)=> pushEvent('tool/call', evt))
// }
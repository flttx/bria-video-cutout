import { readFile } from 'node:fs/promises';
import { downloadFile } from './bria/client.js';
import { AppError } from './errors.js';

export type KlingRegion='china'|'global';
export const KLING_MODEL='kling-3.0';
export const KLING_FLASH_MODEL='kling-4.0-flash';
export const KLING_DURATION=6;
export const KLING_PROMPT="One uninterrupted six-second view of only the reference subject against a pure white (#FFFFFF) background, with a fixed camera. Treat the subject as a completely rigid, inanimate display object. Lock its exact reference pose: the relative positions, distances and angles of every part must remain unchanged throughout. No articulation or independent motion of any part; no walking, gestures, expression changes, breathing, bending, stretching or secondary motion. The only movement is rotation of the entire object together around one fixed vertical axis through its center. Follow this gentle sequence: start at the reference orientation; slowly rotate the whole object about 15 degrees to the viewer's left by 2 seconds; smoothly return to the original reference orientation by 4 seconds; then slowly rotate the whole object about 15 degrees to the viewer's right by 6 seconds. Ease smoothly at the change of direction, without shaking, wobbling or sudden acceleration. Keep the reference-facing surfaces visible; do not reveal the rear or make large turns. Preserve the original shape, proportions, colors, materials, labels and surface details. Preserve the input image composition exactly: keep the entire subject horizontally centered in the lower-middle of the portrait frame, its center at about 59 percent of the image height. Keep its size unchanged from the input, within 66 percent of frame width and 58 percent of frame height, leaving generous white margins on both sides and above. Do not enlarge or recenter the subject. Keep every extremity fully inside the frame, without translation, tilting, morphing, flicker, cuts or jumps. Keep the space around and below it empty white. Do not add any pedestal, base, platform, rotating disk, display stand, table, floor, support, scenery, props, text overlays or other objects absent from the reference. Maintain consistent neutral lighting and a uniform white background, without gradients, horizon lines, zoom, pan or tilt.";
export interface KlingTaskUsage {outputDuration?:number;creditsUsed?:number}
export interface KlingTask {id:string;status:'submitted'|'processing'|'succeeded'|'failed';url?:string;usage?:KlingTaskUsage}
export interface KlingOmniFlashInput {
  views:{slotId:string;assetUrl:string}[];
  prompt:string;
  externalId:string;
  resolution?:'720p';
  duration?:6;
  aspectRatio?:'9:16';
}
export type KlingGateway=Pick<KlingClient,'region'|'submit'|'query'|'download'>&Partial<Pick<KlingClient,'submitOmniFlash'>>;

export function buildTurntablePrompt(referSlotIds:string[]):string {
  const refs=referSlotIds.map(id=>`@${id}`).join('、');
  const rotationBody=refs
    ? `第 0 秒首帧必须与首帧输入图 @front 完全一致起步，严禁开场跳切或替换为其他角度；随后商品正面固定从画面右侧向左侧（俯视逆时针方向）以严格恒定的机械转台角速度（全程约每秒 60° 匀速）连续旋转整整一圈（360°），依次自然连贯展示 ${refs} 的真实外观、比例、材质与文字标识，旋转惯性平滑贯穿至最后一帧以便无缝循环衔接第 0 帧；严禁起止缓入缓出，严禁结尾减速刹车、停顿、定格、变速或回弹。`
    : `第 0 秒首帧必须与首帧输入图 @front 完全一致起步，严禁开场跳切或替换为其他角度；随后商品正面固定从画面右侧向左侧（俯视逆时针方向）以严格恒定的机械转台角速度（全程约每秒 60° 匀速）连续旋转整整一圈（360°），严格依据 @front 的真实外观、比例、材质、结构与文字标识自然连贯地展示商品的侧面、背面与另一侧面，旋转惯性平滑贯穿至最后一帧以便无缝循环衔接第 0 帧；严禁起止缓入缓出，严禁结尾减速刹车、停顿、定格、变速或回弹。`;
  return `纯白无接缝影棚背景，从第 0 帧到最后一帧背景始终保持一致的纯白色（#FFFFFF），严禁背景突然变灰、发暗或闪烁；单镜到底一镜完整拍摄，绝不切镜、不跳切、不切换景别。固定三脚架机位全程静止锁定，严禁任何镜头推拉、变焦、拉近特写或主体放大缩小；从第 0 秒到第 6 秒，商品始终保持与 @front 完全一致的画面占比、垂直高度、水平居中位置与底部统一水平线，四周始终保留充足且不变的纯白留白。画面中仅商品自身作为刚体绕中心竖轴原地水平旋转，${rotationBody}商品底部始终稳稳贴合纯白地面旋转，严禁悬浮、上下位移、弹跳或结尾下落。柔光棚顶光照射下，在商品底部正下方的纯白地面上自然生成写实柔和的浅灰色物理接触投影，阴影紧贴商品底边并真实贴合商品三维形态、透空结构与底部轮廓，随商品 360° 旋转实时平滑变化，增强立体落地质感；纯白背景无缝融合、不出现地平线或灰底渐变，严禁新增任何实体底座、转盘、台面或多余道具。`;
}
const invalid=()=>new AppError('KLING_RESPONSE','可灵响应无法确认，请恢复查询原任务；不会自动再次生成。',502);
function record(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function identifier(value:unknown):string{if(typeof value!=='string'||! /^[a-zA-Z0-9_-]{1,200}$/.test(value))throw invalid();return value;}
export class KlingHttpError extends AppError {
  constructor(readonly httpStatus:number){
    super(`KLING_HTTP_${httpStatus}`,`可灵请求失败（HTTP ${httpStatus}），请检查服务端账号配置并恢复查询原任务。`,502);
  }
}
export class KlingClient {
  private readonly base:string;
  constructor(private readonly key:string,readonly region:KlingRegion='china',private readonly transport:typeof fetch=fetch){
    this.base=`https://api-${region==='china'?'beijing':'singapore'}.klingai.com`;
  }
  private async request(path:string,body?:Record<string,unknown>):Promise<unknown>{
    try{
      const response=await this.transport(this.base+path,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(120000),
        headers:{Authorization:`Bearer ${this.key}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
      if(!response.ok)throw new KlingHttpError(response.status);
      const result=record(await response.json());
      if(result.code!==0)throw new AppError('KLING_REJECTED','可灵未返回成功结果，请核对账号权限、额度与原任务。',502);
      return result.data;
    }catch(error){if(error instanceof AppError)throw error;throw new AppError('KLING_CONNECTION','可灵连接中断，请恢复查询原任务；不会自动再次生成。',502);}
  }
  async submit(file:string,externalId:string){
    const image=await readFile(file);
    if(image.length>50_000_000)throw new AppError('KLING_IMAGE_SIZE','可灵输入图片不能超过 50 MB。',413);
    // Server-to-server Base64: private/local images never require a public URL.
    const data=record(await this.request(`/image-to-video/${KLING_MODEL}`,{
      contents:[{type:'prompt',text:KLING_PROMPT},{type:'first_frame',url:image.toString('base64')}],
      settings:{resolution:'1080p',duration:KLING_DURATION,audio:'off',multi_shot:false},
      options:{external_task_id:identifier(externalId),watermark_info:{enabled:false}},
    }));
    return identifier(data.id);
  }
  async submitOmniFlash(input:KlingOmniFlashInput){
    if(input.views.length<1)throw new AppError('TURNTABLE_MIN_VIEWS_REQUIRED','生成转台视频至少需要 1 张视角图片。',422);
    const [first,...rest]=input.views;
    const contents:Record<string,unknown>[]=[
      {type:'first_frame',id:first!.slotId,url:first!.assetUrl},
      ...rest.map(view=>({type:'refer_image',id:view.slotId,url:view.assetUrl})),
      {type:'prompt',text:input.prompt},
    ];
    const data=record(await this.request(`/omni-video/${KLING_FLASH_MODEL}`,{
      contents,
      settings:{resolution:input.resolution??'720p',duration:input.duration??6,aspect_ratio:input.aspectRatio??'9:16'},
      options:{external_task_id:identifier(input.externalId),watermark_info:{enabled:false}},
    }));
    return identifier(data.id);
  }
  async query(value:string,external=false):Promise<KlingTask|undefined>{
    const rows=await this.request(`/tasks?${external?'external_task_ids':'task_ids'}=${identifier(value)}`);
    if(!Array.isArray(rows))throw invalid();
    if(!rows.length&&external)return;
    if(rows.length!==1)throw invalid();
    const row=record(rows[0]);
    if(row[external?'external_id':'id']!==value)throw invalid();
    const id=identifier(row.id),status=row.status;
    if(status!=='submitted'&&status!=='processing'&&status!=='succeeded'&&status!=='failed')throw invalid();
    const usageRaw=row.usage&&typeof row.usage==='object'&&!Array.isArray(row.usage)?row.usage as Record<string,unknown>:undefined;
    const outputDuration=typeof usageRaw?.output_duration==='number'&&Number.isFinite(usageRaw.output_duration)?usageRaw.output_duration:undefined;
    const creditsCandidate=usageRaw?.credits_used??usageRaw?.credits??usageRaw?.cost;
    const creditsUsed=typeof creditsCandidate==='number'&&Number.isFinite(creditsCandidate)?creditsCandidate:undefined;
    const usage=outputDuration!==undefined||creditsUsed!==undefined?{...(outputDuration!==undefined?{outputDuration}:{}),...(creditsUsed!==undefined?{creditsUsed}:{})}:undefined;
    if(status!=='succeeded')return {id,status,...(usage?{usage}:{})};
    if(!Array.isArray(row.outputs))throw invalid();
    const output=row.outputs.map(record).find(item=>item.type==='video');
    if(typeof output?.url!=='string')throw invalid();
    return {id,status,url:output.url,...(usage?{usage}:{})};
  }
  async download(url:string,file:string,maxBytes:number){
    try{await downloadFile(url,file,this.transport,maxBytes,'可灵');}
    catch{throw new AppError('KLING_DOWNLOAD','可灵视频下载失败，可恢复查询原任务。',502);}
  }
}
export function klingSettings(env:NodeJS.ProcessEnv):KlingClient|undefined{
  const key=env.KLING_API_KEY?.trim();if(!key)return;
  const region=env.KLING_API_REGION?.trim()||'china';
  if(region!=='china'&&region!=='global')throw new AppError('KLING_CONFIG','KLING_API_REGION 仅支持 china 或 global。');
  if(/[\r\n\x00]/.test(key))throw new AppError('KLING_CONFIG','可灵密钥格式无效。');
  return new KlingClient(key,region);
}
export function klingFlashEnabled(env:NodeJS.ProcessEnv):boolean{
  const raw=env.KLING_FLASH_ENABLED?.trim().toLowerCase();
  return !!env.KLING_API_KEY?.trim()&&(raw==='true'||raw==='1');
}

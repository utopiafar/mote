import type {OperationState} from '@mote/shared';

export const operationStateLabels:Record<OperationState,string>={
  waiting:'排队中',
  running:'运行中',
  blocked:'受阻',
  failed:'失败',
  cancelled:'已取消',
  succeeded:'完成',
  stale:'来源变化待重验',
  superseded:'已更新至新版本',
  skipped:'已跳过',
};

export const operationKindLabels:Record<string,string>={
  'recording-sync':'录音同步',
  'material-organizer':'资料整理',
  image:'图片处理',
  file:'文件处理',
  capture:'截图处理',
  memory:'记忆整理',
  workflow:'上下文处理',
  import:'资料导入',
  query:'问答',
  insight:'洞察',
  embedding:'检索向量计算',
  'material-index':'资料检索索引',
};

export const operationStepLabels:Record<string,string>={
  'material.organizer':'资料整理',
  'memory.provider-reconcile':'记忆供应商核对',
  'images.ocr':'文字识别',
  'images.understanding':'图片理解',
  'images.derived':'图片衍生成果',
  'material.index':'资料检索索引',
  'files.pipeline':'内容提取',
  'files.summary':'文件摘要',
  'file-step':'格式处理',
  'perception.ocr':'文字识别',
  'perception.semantic':'图片理解',
  'memory.batch':'记忆批次',
  'memory.extract':'提取记忆',
  'memory.review':'独立审核',
  'imports.prepare':'分析原件',
  'imports.commit':'保存记录',
  'query.run':'问答',
  'insight.run':'洞察',
  'lifecycle-window':'后台整理窗口',
  'actions.extract':'日程分析',
  'embedding.capture':'记录向量索引',
  'embedding.file':'文件片段向量索引',
  'embedding.query':'检索向量计算',
};

export const operationReasonLabels:Record<string,string>={
  archive_only:'未安排摘要',
  processor_response_unknown:'上次处理结果未知，需要确认后重试',
  processor_still_running:'处理器仍在运行',
  recovery_window_exhausted:'恢复期限已结束，需要手动重试',
  attribution_context_changed:'来源说明变化，旧任务已取消',
  authority_changed:'输入授权变化，旧任务已取消',
  recording_transcript_not_ready:'厂商转写尚未就绪',
  recording_transcript_format_unsupported:'厂商转写格式尚不支持',
  appledouble_metadata:'这是 AppleDouble 文件系统元数据，原件已保留，已跳过内容处理。',
  awaiting_confirmation:'等待确认',
  interrupted:'运行已中断，请重试',
  timeout:'执行超时，请重试',
  model_unconfigured:'配置模型服务',
  dependency_failed:'依赖步骤未完成，先检查上游任务',
  processor_version_unavailable:'处理器版本不可用',
  processing_disabled:'处理队列已停用',
  cancelled:'已取消',
  lease_expired:'运行中断，等待恢复',
  summary_disabled:'未安排摘要',
  awaiting_activation:'等待记忆任务启动',
  input_changed:'原始资料已更新，旧任务已由新版本替代',
  superseded:'已更新至新版本，旧任务已自动替代',
  memory_job_superseded:'已更新至新版本，旧任务已自动替代',
  shadowed_duplicate:'已由其他来源的相同原件覆盖，无需重复处理',
  provider_not_configured:'配置模型服务',
  unsupported_format:'不支持此文件格式',
};

export function operationStepLabel(kind:string):string {
  return operationStepLabels[kind]
    ||(kind.startsWith('recording.')?'录音同步':kind.startsWith('embedding.query.')?'检索向量计算':'上下文处理');
}

const MAX_DISPLAY_DELAY_MS=10*365*86_400_000;
export function formatNextAvailableAt(availableAt:number,now=Date.now()):string|undefined {
  if(!Number.isFinite(availableAt)||availableAt<=now||availableAt>now+MAX_DISPLAY_DELAY_MS)return undefined;
  const date=new Date(availableAt);
  return Number.isNaN(date.getTime())?undefined:date.toLocaleString();
}

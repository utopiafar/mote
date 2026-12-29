import { moteText } from './i18n.js';
export const MODEL_PROTOCOLS = ['deepseek', 'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'codex-app-server', 'cli-plugin'] as const;
export type ModelProtocol = typeof MODEL_PROTOCOLS[number];
export function isLocalCliProtocol(protocol: ModelProtocol): boolean {
  return protocol === 'codex-app-server' || protocol === 'cli-plugin';
}
export const MODEL_REASONING_EFFORTS = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ModelReasoningEffort = typeof MODEL_REASONING_EFFORTS[number];
export const CODEX_SERVICE_TIERS = ['default', 'fast'] as const;
export type CodexServiceTier = typeof CODEX_SERVICE_TIERS[number];
/** App Server advertises and acknowledges Fast with the wire tier `priority`. */
export function normalizeCodexServiceTier(tier: string): string {
  return tier === 'priority' ? 'fast' : tier;
}
export const MODEL_CONTEXT_WINDOW_LIMITS = Object.freeze({min: 4096, max: 10_000_000, step: 1});
export const DEFAULT_MODEL_MAX_TOKENS = 65_536;
export const MODEL_OUTPUT_BUDGETS = [8192, 16384, 32768, DEFAULT_MODEL_MAX_TOKENS, 128000] as const;
export const DEFAULT_MODEL_REQUEST_TIMEOUT_MS = 300_000;
// A model session can contain tool work and bounded output corrections. Its
// generous default is separate from each HTTP request and host queue waiting.
export const DEFAULT_AGENT_TIMEOUT_MS = 3_600_000;
export const MAX_MODEL_REQUEST_TIMEOUT_MS = 600_000;
export const MAX_AGENT_TIMEOUT_MS = 3_600_000;

export interface ModelProviderPreset {
  id: string;
  name: string;
  group: 'china' | 'international' | 'local' | 'custom';
  protocol: ModelProtocol;
  baseUrl: string;
  description: string;
  docsUrl: string;
  reasoningEffort?: ModelReasoningEffort;
  allowUnauthenticatedLocal?: boolean;
}

export const CHATGPT_PROVIDER = {
  id: 'openai-chatgpt',
  get name() { return moteText("OpenAI · ChatGPT 订阅"); },
  group: 'international',
  protocol: 'codex-app-server',
  baseUrl: '',
  get description() { return moteText("通过 Central 上的 Codex 使用 ChatGPT 额度。所有订阅连接共用此登录。"); },
  docsUrl: 'https://developers.openai.com/codex/auth/',
  reasoningEffort: 'auto',
} as const satisfies ModelProviderPreset;

/** Only a new sign-in may return the short-lived challenge. */
export type DeviceLoginStatus =
  | {status: 'signed_out' | 'pending' | 'failed' | 'expired' | 'unavailable'}
  | {status: 'connected'; planType?: string};
export interface DeviceLoginChallenge {
  status: 'pending';
  verificationUrl: string;
  userCode: string;
}

const openCodeGoRoot = 'https://opencode.ai/inference/go';
export const OPENCODE_GO_PROVIDER = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  group: 'international',
  protocol: 'openai-completions',
  baseUrl: openCodeGoRoot + '/openai/v1',
  modelsUrl: openCodeGoRoot + '/v1/models',
  get description() { return moteText("使用 OpenCode Go 的 API key。"); },
  docsUrl: 'https://opencode.ai/docs/console/go/',
  reasoningEffort: 'auto',
} as const satisfies ModelProviderPreset & { modelsUrl: string };

export interface ModelSettingsParameters {
  provider: string;
  protocol: ModelProtocol;
  baseUrl: string;
  model: string;
  reasoningEffort: ModelReasoningEffort;
  /** Explicit Codex speed selection; never sent to HTTP providers. */
  serviceTier?: CodexServiceTier;
  /** Enabled CLI runtime plugin instance ID when protocol is cli-plugin. */
  pluginInstanceId?: string;
  maxTokens: number;
  /** Total context supported by the selected model and endpoint. */
  contextWindow?: number;
  /** One provider/model request. Null means not applicable to Codex App Server. */
  modelRequestTimeoutMs: number | null;
  /** Complete Agent run, including all model/tool turns. Null disables Mote's total deadline. */
  agentTimeoutMs: number | null;
  allowUnauthenticatedLocal: boolean;
}
export interface ModelSettings extends ModelSettingsParameters {
  apiKey: string;
  headers: Record<string, string>;
  extraBody: Record<string, unknown>;
}
export interface ModelSettingsPublic extends ModelSettingsParameters {
  apiKeyConfigured: boolean;
  headersConfigured: boolean;
  extraBodyConfigured: boolean;
}
export interface CliRuntimeOption {
  instanceId: string;
  packageId: string;
  driverId: string;
  name: string;
  description: string;
  docsUrl?: string;
  defaultModel?: string;
  reasoningEfforts?: ModelReasoningEffort[];
  capabilities: { tools: boolean; images: boolean; importWorkspace: boolean };
}
export interface ModelSettingsView {
  version: 1;
  revision: number;
  source: 'file';
  settings: ModelSettingsPublic;
  /** Every supported node exposes its complete profile assignments. */
  profiles: ModelProfilePublic[];
  defaults: ModelFeatureDefaults;
  /** An omitted entry follows the selected preset's default model. */
  defaultModels: ModelFeatureModels;
  /** Enabled local CLI runtime plugin instances available for cli-plugin profiles. */
  cliRuntimes?: CliRuntimeOption[];
}
export const MODEL_FEATURES = ['chat', 'memory', 'insight', 'import', 'file'] as const;
export type ModelFeature = typeof MODEL_FEATURES[number];
export type ModelFeatureDefaults = Record<ModelFeature, string>;
export type ModelFeatureModels = Partial<Record<ModelFeature, string>>;
export const DEFAULT_MODEL_PROFILE_ID = 'primary';
export const DEPLOYMENT_MODEL_PROFILE_ID = 'env:deployment';
export const MODEL_FEATURE_LABELS: Record<ModelFeature, string> = {get chat() { return moteText("Chat 问答"); }, get memory() { return moteText("Memory 记忆提取"); }, get insight() { return moteText("个人回顾"); }, get import() { return moteText("资料导入"); }, get file() { return moteText("文件分析"); }};
export interface ModelProfile {id: string; name: string; settings: ModelSettings}
export interface ModelProfilePublic {id: string; name: string; settings: ModelSettingsPublic; readOnly?: boolean; source?: 'file'}
export interface ModelSelection {profileId: string; profileName: string; provider: string; model: string}
export interface ModelSettingsInput extends Omit<ModelSettingsParameters, 'contextWindow' | 'pluginInstanceId'> {
  contextWindow?: number | null;
  pluginInstanceId?: string | null;
  /** Omitted secrets retain their saved value; null explicitly clears them. */
  apiKey?: string | null;
  headers?: Record<string, string> | null;
  extraBody?: Record<string, unknown> | null;
}
export interface ModelSettingsUpdate {
  revision: number;
  settings: ModelSettingsInput;
  allowCredentialReuse?: boolean;
}
export interface ModelTestResult {
  ok: boolean;
  code: 'ok' | 'not_configured' | 'timeout' | 'provider_error' | 'invalid_response';
  message: string;
  durationMs: number;
}

/** Provider defaults; discover account-specific model IDs from its catalog and retain manual overrides. */
export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = [
  {id:'codex',get name() { return moteText("本机 Codex"); },group:'local',protocol:'codex-app-server',baseUrl:'',get description() { return moteText("在中央安装并登录 Codex CLI。推理由 Codex 服务完成。"); },docsUrl:'https://developers.openai.com/codex/app-server',reasoningEffort:'auto'},
  {id:'cli-plugin',get name() { return moteText("本机 CLI 插件"); },group:'local',protocol:'cli-plugin',baseUrl:'',get description() { return moteText("使用插件中心已启用的本机 Coding Agent CLI 推理，不转发登录凭据。"); },docsUrl:'',reasoningEffort:'auto'},
  { id: 'custom', get name() { return moteText("自定义接口"); }, group: 'custom', protocol: 'openai-completions', baseUrl: '', get description() { return moteText("选择协议，填写基址和支持工具调用的模型 ID。"); }, docsUrl: '', reasoningEffort: 'auto' },
  { id: 'deepseek', name: 'DeepSeek', group: 'china', protocol: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', get description() { return moteText("DeepSeek 官方接口。模型 ID 以控制台为准。"); }, docsUrl: 'https://api-docs.deepseek.com/', reasoningEffort: 'high' },
  { id: 'qwen', get name() { return moteText("阿里云 / 通义千问"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', get description() { return moteText("百炼密钥须对应所选地域。工作空间以控制台为准。"); }, docsUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope', reasoningEffort: 'auto' },
  { id: 'ark', get name() { return moteText("火山方舟 / 豆包"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', get description() { return moteText("使用方舟 API key；模型栏填写控制台的模型 ID 或推理接入点 ID。"); }, docsUrl: 'https://www.volcengine.com/docs/82379/1795150', reasoningEffort: 'auto' },
  { id: 'glm', get name() { return moteText("智谱 / GLM"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', get description() { return moteText("填开放平台密钥，选择支持工具调用的模型。"); }, docsUrl: 'https://docs.bigmodel.cn/cn/guide/capabilities/function-calling', reasoningEffort: 'auto' },
  { id: 'kimi', get name() { return moteText("月之暗面 / Kimi"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://api.moonshot.cn/v1', get description() { return moteText("使用 Kimi API key，思考方式沿用模型默认。"); }, docsUrl: 'https://platform.kimi.com/docs/api/chat', reasoningEffort: 'auto' },
  { id: 'minimax', name: 'MiniMax', group: 'china', protocol: 'openai-completions', baseUrl: 'https://api.minimax.cn/v1', get description() { return moteText("使用 MiniMax API key。也可切换 Messages 协议并将地址改为 https://api.minimax.cn/anthropic。"); }, docsUrl: 'https://platform.minimax.cn/docs/api-reference/text-chat-openai', reasoningEffort: 'auto' },
  { id: 'qianfan', get name() { return moteText("百度智能云 / 千帆"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://qianfan.baidubce.com/v2', get description() { return moteText("使用新版 API Key（Bearer）；不要填写旧版 OAuth access_token。模型须支持工具调用。"); }, docsUrl: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb', reasoningEffort: 'auto' },
  { id: 'tencent-tokenhub', get name() { return moteText("腾讯云 / TokenHub"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://tokenhub.tencentmaas.com/v1', get description() { return moteText("迁移至 TokenHub 时，同时更换地址和密钥。"); }, docsUrl: 'https://cloud.tencent.com/document/product/1823/130058', reasoningEffort: 'auto' },
  { id: 'hunyuan', get name() { return moteText("腾讯混元（原平台）"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', get description() { return moteText("已有混元凭据仅用于旧连接。新连接选 TokenHub。"); }, docsUrl: 'https://cloud.tencent.com/document/product/1729/111007', reasoningEffort: 'auto' },
  { id: 'siliconflow', get name() { return moteText("硅基流动 / SiliconFlow"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://api.siliconflow.cn/v1', get description() { return moteText("填写完整模型 ID；工具调用与思考能力取决于所选模型。"); }, docsUrl: 'https://docs.siliconflow.cn/docs/api/chat-completions-post', reasoningEffort: 'auto' },
  { id: 'spark', get name() { return moteText("讯飞 / 星火"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://spark-api-open.xf-yun.com/x2', get description() { return moteText("填写 HTTP APIPassword，按版本核对地址和模型 ID。"); }, docsUrl: 'https://www.xfyun.cn/doc/spark/X1http.html', reasoningEffort: 'auto' },
  { id: 'stepfun', get name() { return moteText("阶跃星辰 / StepFun"); }, group: 'china', protocol: 'openai-completions', baseUrl: 'https://api.stepfun.com/v1', get description() { return moteText("使用开放平台 API key；Step Plan 套餐需改为 https://api.stepfun.com/step_plan/v1 并选择套餐可用模型。"); }, docsUrl: 'https://platform.stepfun.com/docs/zh/api-reference/chat/chat-completion-create', reasoningEffort: 'auto' },
  { id: 'openai', name: 'OpenAI', group: 'international', protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', get description() { return moteText("默认使用 Responses；也可切换 Chat Completions。填写账户可用的模型 ID。"); }, docsUrl: 'https://developers.openai.com/api/docs/guides/text', reasoningEffort: 'auto' },
  CHATGPT_PROVIDER,
  { id: 'anthropic', name: 'Anthropic / Claude', group: 'international', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', get description() { return moteText("使用原生 Messages 与工具调用，凭据为 Claude API key。"); }, docsUrl: 'https://platform.claude.com/docs/en/api/overview', reasoningEffort: 'auto' },
  { id: 'gemini', name: 'Google / Gemini', group: 'international', protocol: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', get description() { return moteText("Gemini API key。模型须支持工具调用，保留思考签名。"); }, docsUrl: 'https://ai.google.dev/gemini-api/docs/function-calling', reasoningEffort: 'auto' },
  { id: 'azure-openai', name: 'Azure OpenAI / Foundry', group: 'international', protocol: 'openai-completions', baseUrl: '', get description() { return moteText("填 Azure 资源地址和部署名称，密钥经 api-key 请求头发送。"); }, docsUrl: 'https://learn.microsoft.com/en-us/azure/foundry/openai/latest', reasoningEffort: 'auto' },
  { id: 'xai', name: 'xAI / Grok', group: 'international', protocol: 'openai-responses', baseUrl: 'https://api.x.ai/v1', get description() { return moteText("使用 Responses 接口和 xAI API key；也可切换兼容 Chat Completions。"); }, docsUrl: 'https://docs.x.ai/developers/rest-api-reference/inference/responses', reasoningEffort: 'auto' },
  { id: 'mistral', name: 'Mistral', group: 'international', protocol: 'openai-completions', baseUrl: 'https://api.mistral.ai/v1', get description() { return moteText("使用 Chat Completions；选择支持函数调用的模型。"); }, docsUrl: 'https://docs.mistral.ai/api/endpoint/chat', reasoningEffort: 'auto' },
  { id: 'groq', name: 'Groq', group: 'international', protocol: 'openai-completions', baseUrl: 'https://api.groq.com/openai/v1', get description() { return moteText("Groq 官方兼容接口；模型的参数和工具能力以控制台说明为准。"); }, docsUrl: 'https://console.groq.com/docs/openai', reasoningEffort: 'auto' },
  { id: 'openrouter', name: 'OpenRouter', group: 'international', protocol: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1', get description() { return moteText("填写支持工具调用的完整模型 ID。"); }, docsUrl: 'https://openrouter.ai/docs/quickstart', reasoningEffort: 'auto' },
  OPENCODE_GO_PROVIDER,
  { id: 'ollama', name: 'Ollama', group: 'local', protocol: 'openai-completions', baseUrl: 'http://localhost:11434/v1', get description() { return moteText("Ollama 在中央运行。选择可调用工具的模型。"); }, docsUrl: 'https://docs.ollama.com/api/openai-compatibility', reasoningEffort: 'auto', allowUnauthenticatedLocal: true },
  { id: 'lm-studio', name: 'LM Studio', group: 'local', protocol: 'openai-completions', baseUrl: 'http://localhost:1234/v1', get description() { return moteText("先在中央所在机器启动 LM Studio 服务，模型须支持工具调用。"); }, docsUrl: 'https://lmstudio.ai/docs/developer/openai-compat/tools', reasoningEffort: 'auto', allowUnauthenticatedLocal: true },
];

export function modelProvider(id: string): ModelProviderPreset | undefined {
  return MODEL_PROVIDER_PRESETS.find(provider => provider.id === id);
}

/** Credential-free receipt of the configuration actually leased by one task. */
export interface ModelConfigurationReceipt {owner:'models';fingerprint:string;revision:number;profileId:string;provider:string;model:string}

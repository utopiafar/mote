import { moteText } from '@mote/shared/i18n';
import {commonFailureMessage} from '@mote/shared/web-shell';
/** Display follows protocol codes, never provider text or semantic matching. The
 * server's allowedActions remains the authority for recovery controls. */
const messages: Record<string, string> = {
    release_access_denied: '更新访问被拒绝。检查网络和发布权限。',
    release_not_found: '暂无可验证的更新。仅支持已签名发布。',
    release_rate_limited: 'GitHub 暂时限制请求，稍后重试。',
    invalid_manifest_signature: '发布清单签名无效，已停止更新。',
    unknown_release_key: '发布密钥不受信任，已停止更新。',
    release_channel_mismatch: '发布渠道与当前设置不匹配，已停止更新。',
    release_identity_mismatch: '发布信息与当前组件不匹配，已停止更新。',
    update_request_cancelled: '更新检查已取消。',
    release_check_failed: '更新检查未完成，检查网络和发布服务后重试。',
    external_result_unknown: '外部处理结果待确认。先查看任务回执。',
    file_processing_active: '文件仍在处理中，等待当前任务结束后再操作。',
    file_processing_archive_only: '此文件当前采用仅归档策略，未安排内容处理。',
    file_processing_cancelled: '文件处理已取消，查看任务状态。',
    file_forgotten: '此文件已被删除或遗忘，无法继续读取。',
    archive_incomplete: '归档内容不完整，无法导入。检查归档文件。',
    archive_corrupt: '归档校验失败，无法导入。检查归档文件。',
    archive_changed: '归档内容已变化。重新读取回执再确认。',
    archive_conflict: '归档状态已变化。重新读取回执再确认。',
    archive_not_ready: '归档尚未准备好，查看导出任务状态。',
    archive_cancelled: '归档操作已取消。',
    archive_too_large: '归档超过节点当前大小限制，检查归档和容量配置。',
    archive_import_unavailable: '归档导入服务暂不可用，检查节点状态后重试。',
    conversation_changed: '对话状态已变化，重新读取后继续。',
    conversation_storage_limit: '对话存储已达到容量限制，检查存储用量后再试。',
    ask_revoked: '查询授权已撤销。重新确认授权。',
    ask_cancelled: '查询已取消。',
    ask_evidence_changed: '查询所用资料已变化，重新核对证据后发起查询。',
    ask_resume_invalid: '此查询当前不能继续，重新读取运行状态。',
    ask_unavailable: '查询服务暂不可用。',
    task_retry_invalid: '此任务当前不能重试，重新读取任务状态。',
    model_configuration_unavailable: '模型配置暂不可用，检查模型设置和授权。',
    model_snapshot_unavailable: '任务所需模型不可用。核对模型设置。',
    processor_response_unknown: '上次处理结果未知，需要确认后重试',
    processor_still_running: '处理器仍在运行',
    archive_only: '按归档策略未安排内容处理',
    summary_disabled: '未安排摘要',
    appledouble_metadata: '这是 AppleDouble 文件系统元数据，原件已保留，已跳过内容处理。',
    processing_disabled: '处理队列停用。启用后继续。',
    snapshot_input_expired: '快照临时原件已清理。重新同步来源文件。',
    context_lineage_incomplete: '这段历史证据不全，无法安全发往远程模型。新建对话，或改用本地模型并重新提供证据。',
    context_evidence_restricted: '所选模型无权读取部分历史资料。换本地模型或新建对话。',
    import_directory_missing: '中央目录不存在或文件已移动。核对路径。',
    import_directory_unreadable: '中央无法读取该目录。检查访问权限后重新提交',
    import_directory_required: '该路径不是目录。填写中央所在机器上可读取的目录',
    ocr_worker_unavailable: '本地 OCR 服务正在准备，恢复后将自动继续。',
    model_profile_missing: '所选模型配置不存在，重新选择。',
    model_profile_read_only: '部署配置为只读，复制为新预设后编辑。',
    model_profile_in_use: '该配置仍是某项功能的默认模型，先修改功能默认值。',
    model_settings_invalid: '模型配置无效，检查填写的参数。',
    model_settings_conflict: '模型设置已发生变化，刷新后重试。',
    model_settings_credential_reuse: '模型连接已变化。确认复用凭据，或更换、清除凭据。',
    model_missing: '处理所需的本地模型尚未安装；原件与已保存成果保留。', not_installed: '所需本地模型尚未安装。', blocked: '此步骤需要处理，查看当前具体原因。',
    model_catalog_unavailable: '模型目录不可读。核对连接，或填写模型 ID。',
    model_settings_unavailable: '模型设置暂不可用，检查服务状态后重试。',
    model_settings_prepare_failed: '无法准备新的模型配置，原配置保持使用。',
    model_settings_save_failed: '模型设置未能保存，原配置保持使用。',
    model_settings_commit_uncertain: '模型设置保存待核实。刷新设置。',
    validation: '输入格式无效，检查必填项和取值范围。', conflict: '资料状态已变化或当前配置不支持此操作，刷新后重试。', deleted: '该条目已删除，排队重试不能恢复它。', too_large: '内容超过大小限制，分批处理。', unavailable: '服务暂不可用，检查节点状态与模型配置。', storage_full: '存储已满。清理空间或调整上限。', internal: '请求未完成，使用请求编号查看诊断记录。', model_not_configured: 'Agent 未配置。在中央配置模型后重试。',
    actions_disabled: '日程分析未开启，检查发现设置。', actions_closed: '日程分析服务已停止，检查节点状态。', action_settings_changed: '日程分析设置已变化，重新分析。', action_analysis_failed: '日程分析未完成，查看批次状态后重试。', invalid_action_output: '模型返回的日程建议未通过校验，重试分析。',
    provider_failed: '模型服务未完成请求，查看任务状态。', model_failed: '模型服务未完成请求，查看任务状态。', agent_response: '模型返回的结果未通过校验。',
    timeout: '请求等待超时，查看任务状态。', provider_timeout: '请求等待超时，查看任务状态。', network: '连接暂时中断，检查网络。', provider_network: '连接暂时中断，检查网络。', rate_limited: '模型服务暂时限流，等待任务更新。',
    provider_unavailable: '模型服务暂时不可用，检查服务配置。', provider_quota: '模型服务额度不足，补充额度后继续。',
    configuration_changed: '模型配置已变，完成步骤保留。到任务中心确认。', model_unconfigured: '先完成模型配置。',
    provider_authentication: '模型认证失败。核对凭据。', provider_endpoint: '模型服务地址不正确，检查配置。', provider_redirect: '模型服务重定向未获允许，检查地址配置。',
    worker_offline: '处理服务离线，检查服务状态。', worker_interrupted: '处理曾中断，查看任务中心的恢复状态。', interrupted: '运行已中断，查看历史结果后重新发起。',
    recovery_window_exhausted: '自动恢复期限已结束，在任务中心手动重试。', awaiting_confirmation: '等待你确认后继续。', evidence_changed: '原始资料已更新，旧结果已由新版本替代。',
    input_changed: '原始资料已更新，旧任务已由新版本替代。', superseded: '已更新至新版本，旧任务已自动替代。', memory_job_superseded: '已更新至新版本，旧任务已自动替代。', shadowed_duplicate: '已由其他来源的相同原件覆盖，无需重复处理。', understanding_input_changed: '原始资料已更新，旧理解结果已由新版本替代。',
    memory_input_pending: '所需资料仍在处理中，就绪后会自动继续。', memory_input_failed: '所需资料处理失败，查看来源并修复后重新检查。', memory_input_unavailable: '所需资料不可用，查看来源与处理状态。', memory_input_outside_selection: '新产物不在本次选择的证据范围内，重新发起提取。', memory_strategy_unavailable: '本次选择的方案已不可用，重新选择方案并发起提取。', memory_authorization_revoked: '来源授权已撤销，未完成的方案已停止。',
    memory_owner_material_required: '旧任务须用正式资料核对归属，无法自动继续。保留已审核结果，可取消未完成任务。',
    memory_context_required: '当前授权资料不能提供所需语境，未完成范围已保留。',
    memory_feedback_planning_failed: '内部规划未完成，已存结果和待处理范围保留。查看失败原因。',
    memory_feedback_planner_failed: '内部规划执行失败，未自动重放未知错误。',
    memory_feedback_plan_invalid: '内部规划结果未通过校验，未完成范围已保留。',
    memory_feedback_planning_cancelled: '内部规划已停止，未完成范围已保留。',
    memory_integration_unreadable: '整合证据不可读，未完成窗口保留。核对来源授权。',
    memory_integration_no_delivery: '整合未读取有效证据，待处理窗口保留。',
    memory_provider_unsupported_input: '当前记忆引擎不支持此证据。更换方案后重试。',
    processor_instance_unavailable: '处理插件实例已停用，检查配置后重试。', pipeline_instance_unavailable: '处理插件实例已停用，检查配置后重试。', consumer_instance_unavailable: '处理插件实例已停用，检查配置后重试。',
    cancelled: '已停止', cancelled_by_user: '已停止', unauthorized: '访问凭据已失效。重新连接。', forbidden: '当前连接没有访问权限。', not_found: '资料不存在或已删除。', request_path_too_long: '请求路径过长，检查链接。',
};
export function failureMessage(failure?: {
    code?: string;
    message?: string;
    safeMessage?: string;
} | string | null,status?:number,fallback?:string): string {
    const code = typeof failure === 'string' ? failure : failure?.code;
    const common=code&&commonFailureMessage(code,status);
    if(common)return common;
    if (code && Object.hasOwn(messages, code))
        return moteText(messages[code]);
    if (fallback) return fallback;
    return code && /^[a-z][a-z0-9_.-]{0,99}$/.test(code) ? moteText('操作未完成。错误码：{0}', code) : moteText('请求未完成，稍后重试。');
}

# 验证规范

[English](testing.md) · **简体中文**

按改动风险自主选择合适的验证范围——从定向单测、真实入口联调到本地隔离的 E2E 与浏览器用户旅程均可由模型自行决定。

<a id="daily-feedback"></a>
<a id="test-layers"></a>

## 检查选择

选择真正覆盖本次改动行为的检查。可用 `npm run check:affected -- --dry-run` 预览受影响模块（仅作参考，不算通过证据）。

<a id="risk-based-review"></a>
<a id="regression-test-design"></a>

## 测试质量与诚实底线

- 优先使用真实领域对象与公开入口；仅对外部服务和不可用平台边界做模拟。
- 测试只使用生成资料与隔离临时 profile，绝不接触个人真实资料、真实账号或日常设备。
- 不得削弱断言、缩小必需输入、放宽超时或绕过入口来换取测试通过。

<a id="early-integration-and-candidate-checks"></a>

## 本地验证与显式确认边界

- **模型按风险自决（本地隔离）**：单测、集成测试、整包回归、以及基于生成资料与隔离 profile 的本地 E2E / 浏览器用户旅程。
- **需用户显式确认**：消耗费用的真实模型调用、真实第三方账号／租户、物理真机操作、以及正式发版签名。

<a id="logs"></a>

## 证据汇报

如实说明实际运行与未覆盖的范围，并区分生成资料、模拟器、真机、第三方账号与真实模型证据。构建通过不代表真机行为或模型语义质量。

<a id="manual-plugin-stage-and-release-journeys"></a>
<a id="reusable-synthetic-persona"></a>

参考：[CI](ci.md)、[测试操作手册](testing-runbook.md)、[生成资料](synthetic-persona-dataset.md)。

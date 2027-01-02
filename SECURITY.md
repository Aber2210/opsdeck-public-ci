# SECURITY.md

## 报告渠道（安全漏洞）
- **报告归属仓说明**：外部安全报告统一面向对外发布仓 **`Aber2210/deck-compass`**（由本地孤立无父 `release` 分支纯净导出推送、经维护者核验后转公开）。全量开发仓 `Aber2210/opsdeck` 为保留完整内部历史的**私有仓库（private）**，永不转公开、不对外开放 Issues/Security 入口，外部研究者请勿向其提交。
- **首选渠道（需 `deck-compass` 公开并已启用 Private Vulnerability Reporting）**：通过 GitHub Private Vulnerability Reporting（私密漏洞报告）在 GitHub 安全加密表单中提交漏洞细节与复现步骤：
  https://github.com/Aber2210/deck-compass/security/advisories/new
  也可进入 `deck-compass` 仓库 `Security`（或 `Security and quality`）标签页 → `Advisories` → `Report a vulnerability`：
  https://github.com/Aber2210/deck-compass/security
- **PVR 开关说明与适用条件**：Private Vulnerability Reporting（私密漏洞报告）让外部研究者不必在公开 Issue 暴露漏洞，而是在 GitHub 私有安全公告区向维护者提交 PoC 与影响说明，并可协作临时私有 fork 修复与协调披露。**GitHub 官方该功能面向公开仓库（public repository）提供**，且需仓库所有者在 `Settings → Code security and analysis → Private vulnerability reporting` 显式开启；在 `deck-compass` 尚为私有或未开启该开关时，上述链接对外部用户返回 404 或不可用。
- **私密表单未开启时的安全兜底（防公开泄露）**：如果上方链接返回 404、`deck-compass` 尚未转公开或 `Report a vulnerability` 入口未开放，**请勿在公开 Issue 中粘贴漏洞细节、PoC、利用脚本或敏感配置**，也请勿在公开渠道披露私有全量仓内部提交内容。仅在 `deck-compass` 已公开的前提下，可发布一个**不含任何漏洞技术细节**的公开 Issue（标题前缀 `[security-contact]`，正文仅写「请求维护者提供私密安全沟通渠道」），或经维护者 GitHub 主页公开联系方式私下建立私密通道后，再提交完整报告。
- **关于 PGP / 邮件**：当前未单独公布 PGP 公钥指纹，请勿依赖未验证的第三方密钥；在 PVR 开启时优先使用上方 GitHub 加密私密通告，未开启时严格走上述「不含技术细节的联系请求」流程。

## 安全响应与披露目标
- 维护者目标：72 小时内确认收到报告，90 天内完成协调披露（修复版本与致谢；如需 CVE 经 GitHub CNA 或 MITRE 申请）。以上为维护者响应目标，非外部商业服务 SLA 保证。

## 范围
- Electron 主进程 IPC 面、LAN/API/Prometheus 服务端、config-server、插件沙箱逃逸、保险库加密。

## 不在范围
- 本机用户即 root 的攻击模型（插件/命令本身即代码执行——见 docs/07 威胁模型）。

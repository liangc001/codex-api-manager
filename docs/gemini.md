# Gemini CLI Google 账号（旧入口）

[返回首页](../README.md)

1.0.67 起，界面改为用户实际使用的 [Antigravity CLI（agy）](agy.md)。旧 Gemini 账号文件保留，但不转换成 agy 登录；以下为原 Gemini 接入记录。

在主界面选择 **Gemini CLI**。这里管理 Google OAuth 登录账号，与 Codex、Claude API 列表分开。

## 使用

- **保存当前登录**：将本机 Gemini CLI 已登录的 Google 账号保存到列表。同一邮箱更新已有项，不覆盖其他账号。首次保存会向 Google 官方用户信息接口核对邮箱；登录过期时先在 Gemini CLI 中刷新或重新登录。
- **添加账号**：在独立目录打开已安装的官方 Gemini CLI，按终端提示完成 Google 登录。新账号通过 Google 身份核对后自动出现在列表，当前全局登录保持原样；用户可随时取消添加。完成后可以正常关闭登录终端。
- **切换**：先退出正在运行的 Gemini CLI，选择账号并打开新终端。更改的是实际 OAuth 凭据和认证模式，不只改变界面邮箱。简洁版的 **启动** 连续完成切换与打开终端。
- **重命名 / 移除**：修改列表备注或移除保存项。移除不会注销 Google 账号、撤销 Google 授权或删除 CLI 当前登录。
- **撤销切换**：恢复上一次切换前的三个认证文件；若它们已被其他程序改变，则保留现有文件并拒绝覆盖。

若尚未安装，在终端执行 `npm install -g @google/gemini-cli`，然后重新检测或打开管理工具；也可查看官方安装说明。管理工具不内置或静默安装 Gemini CLI。

## 存储和恢复

- `data/gemini-accounts.enc`：整体加密的账号、邮箱、OAuth Token 和上次切换备份，使用现有 `data/secrets.key`。不能只复制账号文件而漏掉密钥。完整便携目录的持有者可以解密其中的凭据，只迁移给自己的电脑。账号不进入 API 配置导出，也不随官方 EXE 分发。
- `data/gemini-switch-recovery.enc`：多文件切换的加密恢复记录。成功后移除；异常退出后在安全条件下回滚。检测到外部更改或运行中的 CLI 会保留记录，避免覆盖。
- 官方 CLI 的当前登录仍在 `~/.gemini/oauth_creds.json`、`google_accounts.json` 和 `settings.json`。支持官方 `GEMINI_CLI_HOME`（其下再取 `.gemini`）。这些是 CLI 需要的本地凭据格式，管理工具只改认证相关字段，保留用户主题、MCP 等设置。
- 新账号登录的独立目录在 `data/cache/gemini-login/login-<随机 ID>`，限制当前 Windows 用户和 SYSTEM 访问。CLI 按自身格式写入运行凭据；自建登录终端退出且添加完成/取消后，运行中的管理工具清理该目录。管理工具先退出而终端还开着时，会保留该终端所需目录，不杀死用户终端。

## 认证和代理边界

保存新身份时只向固定的 `https://www.googleapis.com/oauth2/v2/userinfo` 核对邮箱，不跟随跳转，不保存返回的其他资料，不显示服务端原始错误或 Token。官方 CLI 负责浏览器登录和后续 Token 刷新；本工具不索取 Google 密码、不抓浏览器 Cookie、不自行冒用 OAuth 客户端。

从工具打开的 Gemini 终端使用当前普通 VPN 入口，并清除继承的 API Key、Vertex 和其他认证覆盖变量；不会混用 agy。身份核对请求也使用宿主的 VPN 网络路径。自己在外部终端运行时，仍受该终端、项目和系统设置影响。

当前支持 Gemini CLI 默认的文件凭据模式。设置了 `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true` 的系统凭据库模式暂不接管，不清空或改写 Windows 凭据库。系统策略强制其他认证方式时拒绝切换。Google 登录失效、撤销授权或新电脑要求验证时，需要重新走官方登录。

## 实现与验证

`gemini.mjs` 提供加密账号仓库、身份一致性检查、真实切换、撤销和恢复；`desktop/gemini-cli.cjs` 负责官方终端启动、隔离登录、进程检查和代理环境；`public/gemini-ui.js` 接入现有客户端页签和简洁版。

配置依据 Google 官方源码：[路径](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/paths.ts)、[OAuth](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/oauth2.ts)、[账号缓存](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/userAccountManager.ts)。

执行 `node --test test/gemini.test.mjs` 和 `node test/gemini-ui.mjs`；打包后 UI 测试可传入解包 EXE。测试使用合成登录与本地模拟，验证凭据切换、运行中保护、加密、异常恢复、跨客户端隔离和主题布局，不登录真实 Google 账号，不调用 Gemini 模型。真实浏览器授权需在使用者安装的 Gemini CLI 中完成验收。

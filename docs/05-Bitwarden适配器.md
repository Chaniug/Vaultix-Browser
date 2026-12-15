# 05 · Bitwarden 适配器

> P2 实现说明。官方云与 Vaultwarden 共用同一套代码，仅 endpoints 不同（DEC-002）。
> 代码入口：`src/adapters/bitwarden/`。

## 1. 端点解析

`resolveEndpoints(serverUrl, mode)` 统一构造地址并强制 HTTPS（S-3）：

| mode | apiBase | identityBase |
|---|---|---|
| `bitwarden.cloud` | `https://api.bitwarden.com` | `https://identity.bitwarden.com` |
| `vaultwarden` | 用户输入 origin | `${origin}/identity` |

用户填写的 origin 走运行时 `optional_host_permissions`（M-3），manifest 不写死任何第三方域名。

## 2. 登录与解密链

1. `GET /api/accounts/prelogin` 获取 KDF 参数；目前仅支持 PBKDF2-HMAC-SHA256（`kdf === 0`）。
2. `masterKey = PBKDF2(masterPassword, lowercase(email), iterations)`
3. `stretchedKey = PBKDF2(masterKey, masterPassword, iterations)` → Base64 作为登录密码哈希。
4. `POST /identity/connect/token`（`grant_type=password`，可选 2FA 码）获取 access token。
5. `GET /api/sync` 返回 `profile.key`（受保护对称密钥）与 ciphers。
6. AES-256-CBC 解出 64 字节对称密钥（前 32 加密 / 后 32 HMAC）。
7. 字段字符串 `2.iv.ciphertext.mac`：先验 HMAC-SHA256（恒定时间比较），再 AES-256-CBC 解密。

全部基于 Web Crypto API，无 WASM / 远程代码（M-4）。主密码与对称密钥只在内存，
会话快照只写入 `chrome.storage.session`（S-1）。

### 2FA 与 token 刷新

- prelogin 返回 `kdf === 1`（Argon2id）时明确报 `UNSUPPORTED_KDF`——当前轻量构建不含 WASM，
  不伪装成「密码错误」让用户瞎猜。
- Identity 返回 400 时**按响应体**识别 2FA：兼容新版 `two_factor_providers` 对象与旧版
  `TwoFactorProviders` 数组，把可用方式（TOTP / 邮件 / Duo / 恢复代码…）带回 UI 供选择；
  不再把任何 400 都猜成「需要验证码」。支持 `twoFactorRemember`（记住本机 30 天，需用户勾选）。
- access token 到期前 5 分钟主动刷新；多个并发请求共享同一个 refresh Promise（对齐官方
  `refreshTokenPromise`）；服务端提前吊销（401）时强制刷新并重试一次。

## 2.5 保存写回（DEC-010）

`save()` 更新已有条目时先 `GET /api/ciphers/{id}` 读回原文，再只重加密 username / password / URI，
其余字段（`notes` / `fields` / `folderId` / `organizationId` / `login.totp` / URI `match` 策略）
原样透传。Bitwarden 的 `PUT` 是全量替换，直接重建 body 会静默丢失这些数据。
URI 选择按「完整 URL > 同 host > 同注册域」打分，复用原文匹配策略；服务端只读字段不回传。

## 2.6 条目查看 / 编辑（DEC-014）

- `getItem(id)`：`withSessionRetry`（401 且有 refresh token 时强制刷新并重试一次）→ `GET /api/ciphers/{id}`
  （**不复用 60 秒列表缓存**）→ 软删除返回 null → `toCredentialItem` 解密；失败收敛 `logWarn` + null。
- `updateItem(id, patch)`：先 GET 服务端最新 Cipher 作底稿，仅重加密 `patch` 中出现的字段
  （name / username / password / totp / notes / uris），其余字段（fields / folderId / organizationId /
  fido2Credentials / autofillOnPageLoad / 其他 URI 元数据）原样透传；剔除服务端只读字段后 PUT；
  成功后 `cache = null`，失败不动缓存并返回 `ok:false`。
- `notes` / `totp` 传 null 清空（空串亦按 null）；`uris` 整体替换并映射 match（domain=0 … never=5，缺省 null）。
- 能力声明 `capabilities.manage = true`；详细契约与安全边界见 `09-条目查看与编辑.md`。

## 3. 条目映射与 URI 匹配

`Cipher` → `CredentialItem`：id / name / username / password / totp / notes / fields / uris。
URI 匹配支持 domain、host、exact、startsWith、regex、never；正则长度上限 256 且捕获语法错误。
无 URI 的条目不参与 `search`，但会出现在 `listAll`。单条解密失败只跳过该条。

## 4. 测试（T-1 / T-2）

`tests/bitwarden.test.mjs`：
- PBKDF2 主密钥 / 拉伸密钥与 Node 标准库向量一致；
- AES-256-CBC + HMAC 字段解密与篡改检测；
- 模拟 Client API 完成登录 → sync → 解密 → URI 匹配，覆盖 Vaultwarden 端点；
- 官方云 / Vaultwarden 端点配置切换与 HTTP 拒绝；
- 会话快照恢复为就绪适配器；
- 2FA 响应解析（新版对象 / 旧版数组）、provider 字段与 remember、非 2FA 的 400 映射、Argon2 拒绝；
- 401 刷新一次并重试成功；
- 更新 Cipher 时 TOTP / 自定义字段 / 文件夹 / 组织 / URI 匹配策略全部保留。

通行密钥的协议测试另见 `tests/bitwarden-passkeys.test.mjs` 与 `docs/08`。

---

## 决策记录

### DEC-009 · 保留主密码登录，不把 API Key 当作解密凭据
- **问题**：是否用 API Key（`client_credentials`）作为默认登录方式？
- **选项**：A 仅 API Key / B 主密码登录 / C 两者都可以但适配器要求可解密
- **结论**：C（当前实现走 B 路径）。
- **理由**：API Key 只能拿到授权 token，无法派生解密对称密钥；只读填充必须解密字段，
  因此主密码不可省略。Client API 保留 API Key 方法供后续扩展，但不作为解锁凭据。

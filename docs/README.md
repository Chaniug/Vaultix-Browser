# 技术文档索引

按阶段分篇。**入口文件只放指针和当前状态**，每篇独立可读，避免上下文膨胀。

## 当前状态

- **P0~P3 已完成**（2026-11-19）：统一契约、KeePassRPC 适配器、Bitwarden 适配器、填充引擎、锁定策略与 MV3 扩展骨架全部落地。
- **页面内填充与通行密钥已落地**（2026-11-25）：按站点授权的浮层 / 自动填充 / 保存提示条；
  KeePassXC 通行密钥（主世界中继，密码学由 KeePassXC 完成）。Bitwarden 通行密钥待后续批次，原因见 `08`。
- **快捷动作已落地**：键盘快捷键（Alt+Shift+I/T/C/S）与右键菜单复用统一填充服务，明文不进入 UI；命令 / 菜单 id 与 manifest 的一致性有单测覆盖（见 `06`）。
- **Bitwarden 服务完善**（P6）：2FA 方式选择 + token 主动刷新 / 并发去重、保存写回字段保真、默认填充器引导；Bitwarden 通行密钥为实验性（扩展内建 WebAuthn，未经真实服务端验证，见 `05` / `08`）。多凭据认证已加入独立选择窗口，候选只带 opaque id 与展示字段（见 `08` 第 9 节）。
- **设置体验升级**：STATUS 不再等待 Native Messaging 握手（异步预热 + `STATUS_CHANGED` 刷新）；
  KeePassXC 断连后按状态重新握手；设置页提供「允许所有站点」与锁定档位（含 1/2 小时、从不、
  休眠跳变检测）；视觉切到浅色分层 + 分组导航（`ui/modern.css`），支持亮/暗/跟随系统主题；
  对齐 Bitwarden 补上按需申请 `privacy` 的默认密码管理器真开关、复制用户名、Bitwarden 手动同步，
  以及屏蔽域名 / 保存排除 / 逐项自动填充覆盖 / 默认 URI 匹配策略（P0 少打扰控制）；
  popup 提供「当前站点 / 全部条目 / 生成器」三视图，含本地密码生成器与复制验证码；
  站点徽章本地生成，另有打开站点改密入口、紧凑模式与动画开关，P1 收尾。
- **条目查看 / 编辑已落地**（2026-12-15，DEC-014，P7）：契约新增 `manage` 能力与 `ItemDetail` / `CredentialPatch`，
  Bitwarden `getItem` 实时读取 + `updateItem` 局部补丁写回（保留未改字段、清缓存、401 刷新重试）；
  消息 `GET_ITEM` / `UPDATE_ITEM` 仅限扩展页；KeePassXC `manage=false`。
  UI 按方案 A（Popup 内下钻）：列表行 Bitwarden 式图标按钮 + `⋯` 菜单、弹窗内详情 / 编辑子页、弹出独立窗口。
- 门禁：G1~G7 均可单独运行且全绿（`npm run gate:g1` … `npm run gate:g7`）。
- 已确认的硬约束：
  - **许可证**：上游 KeePassXC-Browser 与 bitwarden/clients 均为 GPL-3.0 → 本项目同协议。
  - **后端形态**：KDBX 不在扩展内解密（走 KeePassRPC）；Bitwarden 官方云与 Vaultwarden 共用 Client API，仅 base URL 不同。
  - **门禁**：七道 CI 门禁分开单跑，禁止串联（见 `02`）。
- D-01~D-03 已按推荐默认拍板，决策记录见 `03` 末尾（DEC-005~007）。

## 文档

### 第一组 · 治理（已定稿）

| 文档 | 内容 | 状态 |
|---|---|---|
| [00-项目章程.md](00-项目章程.md) | 使命、场景、in/out of scope、Vaultix 边界、成功标准、待决事项、决策记录 | ✅ |
| [01-开发硬性规约.md](01-开发硬性规约.md) | M 平台 / S 安全 / L 许可证 / C 契约，四系列红线 | ✅ |
| [02-工程规范与门禁.md](02-工程规范与门禁.md) | E 目录 / T 测试 / G 七门禁 / D 文档 / V 提交 | ✅ |

### 第二组 · 技术契约

| 文档 | 内容 | 状态 |
|---|---|---|
| [03-统一契约.md](03-统一契约.md) | `CredentialItem` / `BackendAdapter` 接口、source 标记、capabilities | ✅ |
| [04-KeePassRPC适配器.md](04-KeePassRPC适配器.md) | 配对流程、NaCl 加密、线协议、能力声明 | ✅ |
| [05-Bitwarden适配器.md](05-Bitwarden适配器.md) | 端点切换、登录/2FA、sync、解密链、URI 匹配 | ✅ |
| [06-填充引擎.md](06-填充引擎.md) | 表单识别、字段映射、TOTP、Shadow DOM、快捷动作 | ✅ |
| [07-锁定与安全.md](07-锁定与安全.md) | 会话状态机、存储边界、剪贴板超时 | ✅ |
| [08-通行密钥.md](08-通行密钥.md) | 主世界注入、中继、两套 base64 约定、错误码映射、实测记录 | ✅ |
| [09-条目查看与编辑.md](09-条目查看与编辑.md) | Bitwarden 详情 / 局部更新契约、消息、安全边界与 UI 选型（方案 A） | ✅ |

## 决策记录

重大选择以"问题 → 选项 → 结论 → 理由"四段记录，**追加到对应文档末尾，不单开文件**。
已归档决策：`00-项目章程.md`（DEC-001 ~ 004）、`03-统一契约.md`（DEC-005 ~ 007）、
`04-KeePassRPC适配器.md`（DEC-008）、`05-Bitwarden适配器.md`（DEC-009）。

### 第三组 · P4 写回（已完成，DEC-010 / DEC-011）

写操作从原 out of scope 移出：Bitwarden Cipher 新建/更新、KeePassRPC set-login、
表单提交保存提示；明文凭证只在内存流转，不落盘（S-1 不放宽）。决策记录见 `00` DEC-010 与 `03` DEC-011。

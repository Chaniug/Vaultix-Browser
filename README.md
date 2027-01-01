# Vaultix Browser

> 一个浏览器扩展，同时接管 **Bitwarden 系**与 **KeePassXC** 两类密码库。
> [Vaultix](https://github.com/Chaniug/Vaultix) 的浏览器端补充——移动端与桌面浏览器共用同一套凭证。

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Manifest](https://img.shields.io/badge/Manifest-V3-orange.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Status](https://img.shields.io/badge/Status-P7%20完成-brightgreen.svg)](#路线图)

---

## 它解决什么

Vaultix 管住了手机，但网页登录仍要依赖别的插件。本项目把这件事收拢到**一个扩展**里：

- 访问 **Bitwarden 官方云**或**自建 Vaultwarden** → 走官方 Client API + 加密内核，本地派生密钥解密。
- 访问 **KeePassXC 数据库** → 走 KeePassRPC，由桌面端解密，扩展只拿结果。
- 三种填充入口——工具栏弹窗、页面内浮层、**键盘快捷键 / 右键菜单**——共用同一套后台填充服务：
  明文密码只在后台取出，不进入任何 UI 层。
- Bitwarden 登录支持多类二次验证与 token 自动刷新；保存新密码时保留原有 TOTP / 自定义字段。
- 通行密钥：KeePassXC 由桌面端做密码学；Bitwarden 由扩展内建 WebAuthn（实验性，见 [docs/08](docs/08-通行密钥.md)）。同站点多条通行密钥会弹出独立选择窗口，候选不含任何私钥或后端标识。

对用户而言只有一个下拉框：这次用哪个库。对开发者而言只有一层统一条目模型 `CredentialItem`。

## 设计原则

1. **主密码不落盘。** 扩展内只保留会话期间的派生密钥；锁定策略沿用 Vaultix 的锁定时机模型。
2. **不重复造加密轮。** Bitwarden 侧复用官方 SDK / clients 解密层；KDBX 侧根本不在扩展内解密。
3. **两个后端，一层抽象。** 后端差异被 `BackendAdapter` 接口吸收，UI 与填充引擎不感知来源。
4. **GPL-3.0。** 上游 KeePassXC-Browser 与 bitwarden/clients 均为 GPL-3.0，本仓库保持同协议以兼容复用。

## 架构

```
┌──────────────────────── 浏览器扩展（MV3） ────────────────────────┐
│  统一 UI · 表单识别 · 自动填充                                    │
│                    CredentialItem（统一条目模型）                 │
│        ┌────────────────────┬────────────────────┐               │
│        │ Bitwarden 适配器    │ KeePassRPC 适配器   │               │
│        └─────────┬──────────┴──────────┬─────────┘               │
└──────────────────┼─────────────────────┼─────────────────────────┘
                   │ HTTPS Client API    │ Native Messaging + NaCl
                   ▼                     ▼
        Bitwarden 云 / Vaultwarden    KeePassXC 桌面端
        （扩展内解密）                （桌面端解密）
```

> **规约先行**：开工前已定稿 [项目章程](docs/00-项目章程.md)、[开发硬性规约](docs/01-开发硬性规约.md)、[工程规范与门禁](docs/02-工程规范与门禁.md)。
> 详细契约按阶段分篇，见 [`docs/`](docs/)（入口只放指针）。

## 路线图

| 阶段 | 内容 | 状态 |
|---|---|---|
| P-1 | 立规约：范围、红线、七道 CI 门禁 | ✅ 完成 |
| P0 | 定义 `CredentialItem` / `BackendAdapter` 契约，不涉及后端 | ✅ 完成（G1/G3 通过） |
| P1 | 接通 KeePassRPC（associate → get-logins → get-totp），验证填充 | ✅ 完成 |
| P2 | 接通 Bitwarden（登录 → sync → 解密 → 只读列表），覆盖官方云与自建 | ✅ 完成 |
| P3 | 双源合并搜索、来源标记、冲突选择、锁定策略 | ✅ 完成 |
| P4 | 写回凭证（Bitwarden Cipher / KeePassRPC set-login）+ 保存提示，DEC-010 | ✅ 完成 |
| P5 | 页面内填充浮层、KeePassXC 通行密钥、键盘快捷键与右键菜单 | ✅ 完成 |
| P6 | Bitwarden 登录完善（2FA/刷新）、保存写回保真、默认填充引导、Bitwarden 通行密钥（实验性） | ✅ 完成 |
| P7 | 条目查看 / 编辑：Bitwarden 完整详情与局部编辑（DEC-014）；KeePassXC 点击编辑用户名/密码并写回（DEC-016） | ✅ 完成 |

## 本地开发

```bash
npm ci
npm run typecheck      # G1
npm run lint           # G2（含 Prettier check）
npm run test:core      # G3：协议 / 加密 / 合并 / 锁定单测
npm run gate:g4        # G4：安全静态扫描
npm run gate:g5        # G5：依赖许可证
npm run gate:g6        # G6：构建 + 产物断言
npm run gate:g7        # G7：DOM / 填充集成测试
npm run build          # 产物在 dist/，Chrome 加载已解压的扩展即可
```

首次使用：在设置页填写 Bitwarden 服务地址与邮箱并解锁；KeePassXC 需安装 keepassxc-proxy
并在 KeePassXC 浏览器集成设置中允许本扩展，再点击"配对 KeePassXC"。

## 相关项目

- [Vaultix](https://github.com/Chaniug/Vaultix) — 安卓端主项目
- [bw2keepass](https://github.com/Chaniug/bw2keepass) — Bitwarden / KDBX 格式互转，本项目的加密格式知识来源
- [KeePassXC-Browser](https://github.com/keepassxreboot/keepassxc-browser) — KeePassRPC 协议参考（GPL-3.0）
- [bitwarden/clients](https://github.com/bitwarden/clients) — 官方客户端与 SDK（GPL-3.0）

## 应用商店素材

- `store-assets/`：图标、1280×800 截图、宣传图与上架文案（`LISTING.md`）。
- 用 `python3 scripts/generate-icons.py` 重新生成图标，`python3 scripts/make-screenshots.py` 重新生成截图。
- 隐私政策页面为 `docs/privacy.html`，通过 GitHub Pages（来源 `/docs`）公开。

## 许可

[GPL-3.0](LICENSE) — 与 Vaultix 及上游依赖保持一致。

# 光传 · Trans

[English](./README.en.md) | 简体中文

**在线即用（GitHub Pages 纯静态 HTTPS · 可直接装成离线 PWA）**：<https://lesliechowsh.github.io/trans/>

在手机与电脑之间互传 **剪贴板文字、图片、文件、多文件打包** —— **不联网、不登录、无服务器、纯离线极速光码 PWA**。

> 注：经实机与浏览器声学限制调研（iOS Safari VPIO 强制高通/低通截断、手机扬声器 >16 kHz 声压断崖、OS 降噪滤波等 Web 沙箱硬限制），本项目已专注于跨平台 100% 稳定、静音且高速的 **自适应光码传输**。

## 核心能力

- **自适应高速光码（静态码 + RFC 6330 喷泉 QR）**：基于 `uqr` + 严格 RFC 9285 **Base45**（QR 字母数字模式，编码开销仅 +3.1%）+ Web Worker 自托管 `zxing-wasm`（优先尝试浏览器原生 `BarcodeDetector`，连续漏帧时自动回退 `zxing-wasm`）。短链接/验证码自动出单帧非闪烁静态码，中大文件启用 `raptorq` 喷泉码抗丢帧/乱序；按体积与屏幕宽度自适应切换三档密度（稳健 / 均衡 / 极速），支持 AR 四角框追踪、多镜头切换、闪光灯与屏幕常亮（Wake Lock）。
- **默认 100% 比特级无损，有损必须用户感知并确认**：
  - 文本/代码/SVG/二进制采用 `brotli-wasm`（Q6/Q9，流式防解压炸弹，较 deflate 再省 7%–21%）。
  - **JPEG 原图采用 `jpegxl/jpeg`（e3）无损重压缩**，接收端恢复后 **SHA-256 与原图逐比特 100% 一致**，像素与 EXIF 零损失。
  - `<= 4 MB` 图片始终默认以**原图（无损）**发送；支持用户显式开启「压缩加速（会降画质）」（最高接 25 MB 源图，超过 4 MB 必须明确点击确认才会转为有损传输）。
  - 打包、无损压缩、RaptorQ 喷泉编码全部在独立 `pipeline.worker.ts` 离屏执行，零主线程卡顿。
- **零网络 / 零云端 / 离线 PWA & 极简零术语体验**：零任何业务网络请求与第三方 CDN，Workbox 全量本地预缓存所有 WASM 与编解码模块，已通过真实浏览器 CDP 断网冷重载 E2E 校验；主界面不暴露任何技术术语，发送前不渲染占位二维码，发送中始终展示内容预览。

---

## 快速开始

```bash
bun install
bun run dev          # 本机 http://localhost:5173
bun run dev:https    # 局域网 https（手机访问摄像头必需）
bun run build        # 生产构建（零 CDN、全量 WASM 本地自托管 + PWA 离线缓存）
bun run e2e:dev      # 真实 dev:https 浏览器端到端校验（本机需安装 ego-browser）
bun run verify:ci    # CI 8 道可移植门禁（typecheck / lint / 单测与覆盖率 / 构建 / 产物检查 / 变异测试 / 自测 / 发行包检查）
bun run verify       # 全量 10 道门禁（在 verify:ci 基础上额外包含 dev:https 与生产 ego-browser 端到端校验）
bun run verify:fast  # 快速门禁（跳过浏览器 E2E 与变异测试）
bun run bench:compression  # 可复现的无损压缩算法基准测试（fflate vs brotli-wasm vs jpegxl/jpeg，校验 SHA-256 逐字节一致）
```

> 摄像头仅在 **安全上下文**（`localhost` 或 `https://`）可用。手机直接访问线上地址 <https://lesliechowsh.github.io/trans/>，或用 `bun run dev:https` 进行局域网调试。

---

## 使用方式

1. 两台设备均用浏览器打开光传（可访问 [lesliechowsh.github.io/trans](https://lesliechowsh.github.io/trans/) 或本地自部署，支持安装为桌面/手机 PWA 离线使用）。
2. **发送（发送标签页）**：粘贴剪贴板、拖拽或选择图片/单个文件/多个文件，可选设置提取密码；点击发送自动按体积与屏幕宽度匹配最佳光码密度（短内容单帧秒传，大内容自适应喷泉码）。
3. **接收（接收标签页）**：点击「开始扫码」对准发送端二维码，支持实时四角追踪、切换镜头与手电筒。
4. 收到加密载荷时直接在卡片内输入口令解锁；所有载荷均通过 SHA-256 校验，支持一键复制文字/图片、打开链接、验证码高亮、单文件或 ZIP 包逐文件保存。

---

## 性能档位

| 档位 | 适用体积 / 屏幕 | 喷泉 MTU · 帧率 · 编码 | 典型净速率 | 适用场景 |
|---|---|---|---|---|
| 稳健 | `≤ 1 KB` | `320 B` · `8 fps` · Base45 | ~2.3 KB/s | 验证码、链接、弱光 / 快速首帧锁定 |
| 均衡 | `1–32 KB` / 窄屏手机（`< 500 px`） | `640 B` · `12 fps` · Base45 | ~6.5 KB/s | 日常长文本、代码、高清压缩图片 |
| 极速 | `> 32 KB` 且宽屏（`>= 500 px`） | `1096 B` · `12 fps` · Base45 | ~11.2 KB/s | 原图照片、大文件与多文件 ZIP 包 |

- **隐私与广播属性**：二维码属于面对面可见光传输，屏幕内容可能被附近摄像头拍到；涉及敏感信息（密码、私钥、恢复码）请开启内置 **AES-256-GCM 口令加密**。收到后自动复制默认关闭，防止覆盖本地剪贴板。

---

## 架构概览

```
src/core/protocol    共享契约类型、UTF-8、SHA-256、常量时间比较
src/core/decision    统一可扩展纯决策引擎（Magic>MIME>扩展名格式识别、无损压缩策略、无损默认/有损确认策略、自适应光码密度单一真源，支持 `.extend()` 规则扩展）
src/core/pipeline    统一 v3 管线（SD3 信封、brotli-wasm Q6/Q9 + jpegxl/jpeg 逐字节无损重压缩 + fflate ZIP/deflate 兼容、防炸弹守卫、WebCrypto AES-256-GCM、光码顾问）
src/core/fountain    RFC 6330 RaptorQ 喷泉码链路层（按密度参数化 MTU：320 / 640 / 1096 / 1312）
src/core/optical     高速光码引擎（严格 RFC 9285 Base45、SD2S 静态码 / SD2F 喷泉帧、uqr 矩阵与 RGBA 栅格化）
src/workers          optical-rx.worker.ts（自托管 zxing-wasm 解码）与 pipeline.worker.ts（离屏打包、喷泉编码与原生图片压缩）
src/optical          OpticalTransmitter（Path2D）、OpticalScanner（rVFC + BarcodeDetector/WASM）、原生离屏图片压缩、Worker 客户端、多镜头相机管理、WakeLock
src/app              React 19 + Zustand + Tailwind 极简双标签 UI、PWA 离线生命周期与 Share Target、本地 IndexedDB 历史记录
scripts              verify / 22 组语义变异测试 / 17 类常见格式压缩基准测试 / 产物零 CDN 与隐私门禁 / dev:https 与生产（含 CDP 断网冷重载）ego-browser 端到端校验
docs/CONTRACTS.md    跨模块接口契约（真源）
AGENTS.md            AI 工程纪律、10 道门禁规则与架构不变量
LICENSE              MIT 开源许可
```

## 许可

[MIT](./LICENSE)

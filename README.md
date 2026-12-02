# 声传 · Trans

[English](./README.en.md) | 简体中文

**在线即用（GitHub Pages 纯静态 HTTPS · 可直接装成离线 PWA）**：<https://lesliechowsh.github.io/trans/>

在手机与电脑之间互传 **剪贴板文字、图片、文件、多文件打包** —— **不联网、不登录、无服务器、纯离线 PWA**。

两种物理通道，共用同一套压缩 / 加密 / 喷泉码协议栈：

- **真·无声超声波**：基于 `@vpalmisano/ggwave`（单音 / 双音 FSK + Reed–Solomon），默认载波锁定在 **18.56–19.27 kHz 单音零互调**，配合 20 ms 真实突发包络淡入淡出 + 零相位 4 阶 Butterworth 高通滤波 + 线性幅度上限，CI 硬门禁保证 **17.5 kHz 以下可听频段泄漏 ≤ −70 dBc**；接收端内置 **17.5 kHz 状态流式高通滤除电脑风扇与人声噪声 + 软 AGC**；短文本（OTP、链接、口令）走单帧紧凑直传，中短文本（≤ 512 B）走零分片自包含分块 + XOR 奇偶校验纠错，并支持 **4 字节（1.024 s）静默半双工送达确认（ACK）**。
- **极速光码（自适应喷泉 QR + 科学选型无损压缩栈）**：基于 `uqr` + RFC 9285 **Base45**（QR 字母数字模式，编码开销仅 +3.1%）+ Web Worker 中运行的 `zxing-wasm`（原生 `BarcodeDetector` 连续漏帧时自动回退至 `zxing-wasm`）。默认严格 **100% 字节级无损传输** —— 文本/代码/二进制采用 `brotli-wasm`（Q6/Q9，流式防解压炸弹，较 deflate 再省 7%–21%），JPEG 原图采用 `jpegxl/jpeg`（e3，实测再省 ~26%–34% 且恢复后 SHA-256 与原图 **100% 逐字节一致**）；同时支持用户**主动感知并确认**的「压缩加速（会降画质）」选项（最高接收 25 MB 图片，超过 4 MB 需明确点击确认后才会转为有损压缩发送）。打包、无损压缩、RaptorQ 喷泉编码全部在独立 `pipeline.worker.ts` 离屏执行，零主线程卡顿，按载荷体积与屏幕宽度自适应切换静态码与多帧喷泉码（稳健 / 均衡 / 极速），支持 AR 四角框追踪、多镜头切换、闪光灯与屏幕常亮（Wake Lock）。
- **真·全离线 PWA & 极简零术语消费级体验**：主界面不暴露任何工程术语，发送前不展示占位二维码，发送中始终展示内容预览；适配 iOS 顶部安全区、离线状态提示与 Service Worker 自动预缓存所有 WASM 与 AudioWorklet，并通过真实浏览器断网冷重载 E2E 门禁验证。

---

## 快速开始

```bash
bun install
bun run dev          # 本机 http://localhost:5173
bun run dev:https    # 局域网 https（手机访问麦克风/摄像头必需）
bun run build        # 生产构建（零 CDN、全量 WASM 本地自托管 + PWA 离线缓存）
bun run e2e:dev      # 真实 dev:https 浏览器端到端校验（本机需安装 ego-browser）
bun run verify:ci    # CI 8 道可移植门禁（typecheck / lint / 单测与覆盖率 / 构建 / 产物检查 / 变异测试 / 自测 / 发行包检查）
bun run verify       # 全量 10 道门禁（在 verify:ci 基础上额外包含 dev:https 与生产 ego-browser 端到端校验）
bun run verify:fast  # 快速门禁（跳过浏览器 E2E 与变异测试）
bun run bench:compression  # 可复现的无损压缩算法基准测试（fflate vs brotli-wasm vs jpegxl/jpeg，校验 SHA-256 逐字节一致）
```

> 麦克风与摄像头仅在 **安全上下文**（`localhost` 或 `https://`）可用。局域网手机访问请使用 `bun run dev:https` 或任意 HTTPS 静态站点部署 `dist/`。

---

## 使用方式

1. 两台设备均用浏览器打开 Trans（可直接访问 [lesliechowsh.github.io/trans](https://lesliechowsh.github.io/trans/) 或本地自部署，支持安装为桌面/手机 PWA 离线使用）。
2. **发送（发送标签页）**：粘贴剪贴板、拖拽或选择图片/单个文件/多个文件，可选设置提取密码。系统自动选择最优通道：
   - **≤ 120 B**：默认推荐 **声音传**（无需对准摄像头，免手操作）。
   - **121 B – 512 B**：默认推荐 **扫码传**（也可手动切换声音传）。
   - **> 512 B**：自动使用 **扫码传**（单帧静态码或自适应多帧喷泉码）。
3. **接收（接收标签页）**：
   - **声音接收**：授权麦克风后静默等待接收，后台自动检测环境噪音或麦克风限制并在需要时提示一键切扫码。
   - **扫码接收**：打开摄像头对准二维码，支持实时四角追踪、切换镜头与手电筒。
4. 收到加密载荷时直接在卡片内输入口令解锁；所有载荷均通过 SHA-256 校验，支持一键复制文字/图片、打开链接、验证码高亮、单文件或 ZIP 包逐文件保存。

---

## 性能与物理限制（诚实指标）

| 通道 / 档位 | 载波 / 密度 | 典型净速率 | 适用场景 |
|---|---|---|---|
| 无声声波 · 极致静音（默认） | 18.56–19.27 kHz 单音（零 IMD） | ~5.7 B/s | 验证码、短链接、短口令（免手 + 1s 静默 ACK） |
| 无声声波 · 超高频静音 | 19.22–19.97 kHz 单音（零 IMD） | ~5.7 B/s | 年轻/高敏听觉人群 |
| 无声声波 · 高速静音 | 18.47–20.02 kHz 双音低驱动 | ~11.4 B/s | 中短文本快速无声传输 |
| 无声声波 · 抗噪静音 | 18.98–19.69 kHz 单音双倍积分 | ~2.8 B/s | 嘈杂环境或稍远桌面距离 |
| 极速光码 · 稳健（≤ 1 KB） | MTU 320 B · 8 fps · Base45 | ~2.3 KB/s | 短文本 / 弱光 / 快速首帧锁定 |
| 极速光码 · 均衡（1–32 KB / 手机屏） | MTU 640 B · 12 fps · Base45 | ~6.5 KB/s | 日常长文本、代码、高清极速图片 |
| 极速光码 · 极速（> 32 KB 宽屏） | MTU 1096 B · 12 fps · Base45 | ~11.2 KB/s | 大图片、文件与多文件 ZIP 包 |

- **无声声波上限与硬件限制**：超声波物理带宽有限，因此压缩后硬上限为 **512 B**（超过请用扫码传）。部分设备（特别是 iOS Safari 开启语音处理 VPIO，或 macOS 麦克风模式处于“语音突显”而非“标准”）会在 12–16 kHz 处截断高频——接收页后台自动检测并在受限时提示一键切换扫码接收。
- **隐私与广播属性**：声波与光码本质上是近场广播；涉及敏感信息（密码、私钥、恢复码）请开启内置 **AES-256-GCM 口令加密**。自动复制默认关闭，防止附近设备覆盖剪贴板。

---

## 架构概览

```
src/core/protocol    共享契约类型、UTF-8、SHA-256、常量时间比较
src/core/decision    统一可扩展纯决策引擎（Magic>MIME>扩展名格式识别、无损压缩策略、无损默认/有损确认策略、通道与光码密度单一真源，支持 `.extend()` 规则扩展）
src/core/pipeline    统一 v3 管线（SD3 信封、brotli-wasm Q6/Q9 + jpegxl/jpeg 逐字节无损重压缩 + fflate ZIP/deflate 兼容、防炸弹守卫、WebCrypto AES-256-GCM、智能通道顾问）
src/core/fountain    RFC 6330 RaptorQ 喷泉码链路层（按通道参数化 MTU：64 / 320 / 640 / 1096 / 1312 + 74 B 紧凑声波滴包）
src/core/acoustic    无声超声波引擎（@vpalmisano/ggwave 封装、4 档静音配置、Hann 突发包络 + 零相位 HPF、≤ -70 dBc 频谱检测）
src/core/optical     高速光码引擎（严格 RFC 9285 Base45、SD2S 静态码 / SD2F 喷泉帧、uqr 矩阵与 RGBA 栅格化）
src/core/channel     确定性信道仿真（AWGN、时钟漂移、回声、滤波，用于测试与回环）
src/workers          acoustic.worker.ts（声波编解码）、optical-rx.worker.ts（自托管 zxing-wasm 解码）与 pipeline.worker.ts（离屏打包、喷泉编码与原生图片压缩）
src/audio            MicCapture（44.1–96 kHz AudioWorklet）、SoundPlayer、频谱硬件自检与静默校准
src/optical          OpticalTransmitter（Path2D）、OpticalScanner（rVFC + BarcodeDetector/WASM）、原生离屏图片压缩、Worker 客户端、多镜头相机管理、WakeLock
src/app              React 19 + Zustand + Tailwind 统一双标签 UI、PWA 离线生命周期与 Share Target、历史记录
scripts              verify / 30 组语义变异测试 / 17 类常见格式压缩基准测试 / 产物零 CDN 与隐私门禁 / dev:https 与生产（含 CDP 断网冷重载）ego-browser 端到端校验
docs/CONTRACTS.md    跨模块接口契约（真源）
AGENTS.md            AI 工程纪律、10 道门禁分工与架构不变量
LICENSE              MIT 开源许可
```

## 许可

[MIT](./LICENSE)

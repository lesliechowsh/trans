import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  ClipboardPaste,
  FilePlus2,
  FolderArchive,
  ImagePlus,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  QrCode,
  Radio,
  Sparkles,
  Square,
  Sun,
  UploadCloud,
  Volume2,
  X,
} from "lucide-react";
import clsx from "clsx";
import {
  ACOUSTIC_PROFILES,
  MAX_SAFE_VOLUME,
  MIN_SAFE_VOLUME,
  profileBandwidthHz,
} from "../../core/acoustic";
import { OPTICAL_DENSITIES, OPTICAL_DENSITY_LIST } from "../../core/optical";
import type { BundleFileInput } from "../../core/pipeline";
import * as engine from "../engine";
import {
  pauseAcousticReceiveForPlayback,
  resumeAcousticReceiveAfterPlayback,
} from "../receive-service";
import { useAppStore } from "../store";
import type {
  AcousticProfileId,
  AcousticSendController,
  AcousticTxProgress,
  ChannelChoice,
  OpticalDensityId,
  OpticalSendController,
  OpticalTxProgress,
  PreparedSendPayload,
  TransportKind,
} from "../types";
import {
  ACOUSTIC_MAX_BYTES,
  COMPRESS_THRESHOLD_BYTES,
  MAX_MESSAGE_BYTES,
  formatBytes,
  formatDuration,
  kindLabel,
  subkindLabel,
} from "../util";
import { KindIcon, ProgressBar, StatusPill } from "./ui";

interface SelectedBinaryDraft {
  readonly kind: "image" | "file" | "bundle";
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly originalSize?: number;
  readonly compressedImage?: boolean;
  readonly data?: Uint8Array;
  readonly files?: readonly BundleFileInput[];
}

const ACOUSTIC_PROFILE_ITEMS: ReadonlyArray<{ id: AcousticProfileId; title: string; sub: string }> = [
  { id: "ultra-silent", title: "19.0 kHz 极致无声", sub: "单音零互调（默认）" },
  { id: "high-silent", title: "19.2 kHz 极高无声", sub: "更远人耳阈值" },
  { id: "fast-silent", title: "18.5 kHz 快速无声", sub: "双音提速 ~2×" },
  { id: "robust-silent", title: "19.0 kHz 稳健无声", sub: "远距/噪杂环境" },
];

const WAVE_BAR_DELAYS = [
  0, 0.12, 0.24, 0.08, 0.36, 0.18, 0.44, 0.04, 0.28, 0.16, 0.4, 0.22, 0.1, 0.32, 0.06, 0.26,
];

export function SendView() {
  const sendChannel = useAppStore((state) => state.sendChannel);
  const setSendChannel = useAppStore((state) => state.setSendChannel);
  const draftText = useAppStore((state) => state.draftText);
  const setDraftText = useAppStore((state) => state.setDraftText);
  const settings = useAppStore((state) => state.settings);
  const updateSetting = useAppStore((state) => state.updateSetting);
  const pushToast = useAppStore((state) => state.pushToast);

  const [binaryDraft, setBinaryDraft] = useState<SelectedBinaryDraft | null>(null);
  const [encryptOpen, setEncryptOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [dragActive, setDragActive] = useState(false);

  const [prepared, setPrepared] = useState<PreparedSendPayload | null>(null);
  const preparedRef = useRef<PreparedSendPayload | null>(null);
  useEffect(() => {
    preparedRef.current = prepared;
  }, [prepared]);

  const [preparing, setPreparing] = useState(false);
  const [activeTransport, setActiveTransport] = useState<TransportKind | null>(null);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [acousticProgress, setAcousticProgress] = useState<AcousticTxProgress | null>(null);
  const [opticalProgress, setOpticalProgress] = useState<OpticalTxProgress | null>(null);
  const [opticalFps, setOpticalFps] = useState(
    OPTICAL_DENSITIES[settings.opticalDensity].targetFps,
  );
  const [fullscreenQr, setFullscreenQr] = useState(false);

  const acousticCtrlRef = useRef<AcousticSendController | null>(null);
  const opticalCtrlRef = useRef<OpticalSendController | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingOpticalRef = useRef<{
    payload: PreparedSendPayload;
    density: OpticalDensityId;
    fps: number;
  } | null>(null);

  const textBytes = useMemo(() => new TextEncoder().encode(draftText).byteLength, [draftText]);
  const textSubkind = useMemo(
    () => (draftText.trim().length > 0 ? engine.classifyText(draftText) : null),
    [draftText],
  );

  const estimatedBytes = useMemo(() => {
    if (prepared) return prepared.metadata.compressedBytes;
    if (binaryDraft) return binaryDraft.size + 64;
    if (textBytes > 0) return textBytes + 48;
    return 0;
  }, [prepared, binaryDraft, textBytes]);

  const activeKind = binaryDraft ? binaryDraft.kind : "text";
  const advice = useMemo(
    () => engine.previewTransportAdvice(estimatedBytes, activeKind),
    [estimatedBytes, activeKind],
  );

  const resolvedTransport: TransportKind = useMemo(() => {
    if (activeTransport) return activeTransport;
    if (sendChannel === "acoustic") return "acoustic";
    if (sendChannel === "optical") return "optical";
    return estimatedBytes > 0 ? advice.recommended : "acoustic";
  }, [activeTransport, sendChannel, estimatedBytes, advice.recommended]);

  const acousticBlocked =
    resolvedTransport === "acoustic" && estimatedBytes > ACOUSTIC_MAX_BYTES;

  const stopActive = useCallback(() => {
    const hadAcoustic = acousticCtrlRef.current !== null;
    try {
      acousticCtrlRef.current?.stop();
    } catch {
      /* ignore */
    }
    try {
      opticalCtrlRef.current?.stop();
    } catch {
      /* ignore */
    }
    acousticCtrlRef.current = null;
    opticalCtrlRef.current = null;
    pendingOpticalRef.current = null;
    setActiveTransport(null);
    setPaused(false);
    setFullscreenQr(false);
    if (hadAcoustic) {
      resumeAcousticReceiveAfterPlayback();
    }
  }, []);

  // Unmount cleanup
  useEffect(() => {
    return () => {
      const hadAcoustic = acousticCtrlRef.current !== null;
      try {
        acousticCtrlRef.current?.stop();
      } catch {
        /* ignore */
      }
      try {
        opticalCtrlRef.current?.stop();
      } catch {
        /* ignore */
      }
      acousticCtrlRef.current = null;
      opticalCtrlRef.current = null;
      if (hadAcoustic) resumeAcousticReceiveAfterPlayback();
      engine.forgetPayload(preparedRef.current);
    };
  }, []);

  // Render placeholder QR when optical stage is visible and idle
  useEffect(() => {
    if (resolvedTransport !== "optical" || activeTransport === "optical") return;
    const canvas = qrCanvasRef.current;
    if (!canvas) return;
    engine.renderQrPlaceholder(canvas);
  }, [resolvedTransport, activeTransport]);

  const launchOptical = useCallback(
    async (payload: PreparedSendPayload, density: OpticalDensityId, fps: number) => {
      const canvas = qrCanvasRef.current;
      if (!canvas) {
        pendingOpticalRef.current = { payload, density, fps };
        setActiveTransport("optical");
        return;
      }
      pendingOpticalRef.current = null;
      setError(null);
      setOpticalProgress(null);
      try {
        const ctrl = await engine.startOpticalSend(canvas, payload, {
          density,
          fps,
          onProgress: (p) => setOpticalProgress(p),
          onError: (msg) => {
            setError(msg);
            setActiveTransport(null);
            opticalCtrlRef.current = null;
            pushToast(msg, "error");
          },
        });
        opticalCtrlRef.current = ctrl;
        setActiveTransport("optical");
        setPaused(false);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setActiveTransport(null);
        pushToast(msg, "error");
      }
    },
    [pushToast],
  );

  // Fulfill deferred optical launch once canvas mounts
  useEffect(() => {
    const pending = pendingOpticalRef.current;
    if (!pending || !qrCanvasRef.current) return;
    pendingOpticalRef.current = null;
    void launchOptical(pending.payload, pending.density, pending.fps);
  }, [activeTransport, resolvedTransport, launchOptical]);

  const launchAcoustic = useCallback(
    async (payload: PreparedSendPayload) => {
      setError(null);
      setAcousticProgress(null);
      pauseAcousticReceiveForPlayback();
      try {
        const ctrl = await engine.startAcousticSend(payload, {
          profile: settings.acousticProfile,
          volume: settings.acousticVolume,
          loop: settings.acousticLoop,
          onProgress: (p) => setAcousticProgress(p),
          onEnded: () => {
            acousticCtrlRef.current = null;
            setActiveTransport(null);
            setPaused(false);
            resumeAcousticReceiveAfterPlayback();
            pushToast("无声声波发送完成", "success");
          },
          onError: (msg) => {
            acousticCtrlRef.current = null;
            setActiveTransport(null);
            setPaused(false);
            resumeAcousticReceiveAfterPlayback();
            setError(msg);
            pushToast(msg, "error");
          },
        });
        acousticCtrlRef.current = ctrl;
        setActiveTransport("acoustic");
        setPaused(false);
      } catch (err: unknown) {
        resumeAcousticReceiveAfterPlayback();
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setActiveTransport(null);
        pushToast(msg, "error");
      }
    },
    [pushToast, settings.acousticLoop, settings.acousticProfile, settings.acousticVolume],
  );

  const ingestFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const totalRaw = files.reduce((acc, f) => acc + f.size, 0);
      if (totalRaw > MAX_MESSAGE_BYTES * 2 && files.length > 1) {
        pushToast("多文件总大小过大，请控制在 4 MB 以内", "error");
        return;
      }

      stopActive();
      setError(null);
      setPreparing(true);
      try {
        if (files.length === 1) {
          const file = files[0]!;
          if (file.size > MAX_MESSAGE_BYTES) {
            pushToast("文件超过 4 MB 上限，暂不支持传输", "error");
            return;
          }
          const isImage = file.type.startsWith("image/");
          if (isImage && settings.autoCompress && file.size > COMPRESS_THRESHOLD_BYTES) {
            const compressed = await engine.compressImageFile(file);
            setBinaryDraft({
              kind: "image",
              name: compressed.name,
              mime: compressed.mime,
              size: compressed.size,
              originalSize: compressed.originalSize,
              compressedImage: compressed.compressed,
              data: compressed.data,
            });
          } else {
            const data = new Uint8Array(await file.arrayBuffer());
            setBinaryDraft({
              kind: isImage ? "image" : "file",
              name: file.name,
              mime: file.type || "application/octet-stream",
              size: data.byteLength,
              data,
            });
          }
        } else {
          const entries: BundleFileInput[] = [];
          for (const file of files) {
            entries.push({
              name: file.name,
              data: new Uint8Array(await file.arrayBuffer()),
            });
          }
          setBinaryDraft({
            kind: "bundle",
            name: `${files[0]!.name} 等 ${files.length} 个文件`,
            mime: "application/zip",
            size: totalRaw,
            files: entries,
          });
        }
        setDraftText("");
        if (prepared) {
          engine.forgetPayload(prepared);
          setPrepared(null);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        pushToast(msg, "error");
      } finally {
        setPreparing(false);
      }
    },
    [prepared, pushToast, setDraftText, settings.autoCompress, stopActive],
  );

  // Global paste listener while SendView is mounted (images or text outside textarea)
  useEffect(() => {
    const onGlobalPaste = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;

      const pastedFiles = Array.from(clipboard.files ?? []);
      if (pastedFiles.length > 0) {
        event.preventDefault();
        void ingestFiles(pastedFiles);
        return;
      }

      const activeEl = document.activeElement;
      const inInput =
        activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement;
      if (inInput) return;

      const text = clipboard.getData("text/plain");
      if (text) {
        event.preventDefault();
        setBinaryDraft(null);
        setDraftText(text);
        pushToast("已从剪贴板粘贴文本", "success");
      }
    };

    window.addEventListener("paste", onGlobalPaste);
    return () => window.removeEventListener("paste", onGlobalPaste);
  }, [ingestFiles, pushToast, setDraftText]);

  const startSend = useCallback(
    async (overrideText?: string) => {
      const effectiveText = overrideText !== undefined ? overrideText : draftText;
      const hasBinary = overrideText === undefined && binaryDraft !== null;
      if (!hasBinary && !effectiveText.trim()) {
        pushToast("请先输入文本、粘贴剪贴板或拖入文件", "info");
        return;
      }

      // Prime audio synchronously inside the click handler before any await.
      engine.primeAudio();
      stopActive();
      setPreparing(true);
      setError(null);

      try {
        const packOpts = {
          passphrase: encryptOpen && passphrase.length > 0 ? passphrase : undefined,
          compress: true,
        };

        let nextPrepared: PreparedSendPayload;
        if (hasBinary && binaryDraft) {
          if (binaryDraft.kind === "bundle" && binaryDraft.files) {
            nextPrepared = await engine.preparePayload(
              { kind: "bundle", files: binaryDraft.files, name: "sonicdrop-bundle.zip" },
              packOpts,
            );
          } else if (binaryDraft.kind === "image" && binaryDraft.data) {
            nextPrepared = await engine.preparePayload(
              {
                kind: "image",
                data: binaryDraft.data,
                name: binaryDraft.name,
                mime: binaryDraft.mime,
              },
              packOpts,
            );
          } else if (binaryDraft.data) {
            nextPrepared = await engine.preparePayload(
              {
                kind: "file",
                data: binaryDraft.data,
                name: binaryDraft.name,
                mime: binaryDraft.mime,
              },
              packOpts,
            );
          } else {
            throw new Error("未找到待发送的二进制内容");
          }
        } else {
          nextPrepared = await engine.preparePayload(
            { kind: "text", text: effectiveText, name: "clipboard.txt" },
            packOpts,
          );
        }

        if (prepared && prepared.id !== nextPrepared.id) {
          engine.forgetPayload(prepared);
        }
        setPrepared(nextPrepared);

        const target: TransportKind =
          sendChannel === "auto"
            ? nextPrepared.advice.recommended
            : sendChannel;

        if (target === "acoustic") {
          if (!nextPrepared.advice.acousticAllowed) {
            pushToast("内容超过无声声波 4 KB 上限，已自动切换为高速光码", "info");
            setSendChannel("optical");
            await launchOptical(nextPrepared, settings.opticalDensity, opticalFps);
          } else {
            await launchAcoustic(nextPrepared);
          }
        } else {
          await launchOptical(nextPrepared, settings.opticalDensity, opticalFps);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        pushToast(msg, "error");
      } finally {
        setPreparing(false);
      }
    },
    [
      binaryDraft,
      draftText,
      encryptOpen,
      launchAcoustic,
      launchOptical,
      opticalFps,
      passphrase,
      prepared,
      pushToast,
      sendChannel,
      setSendChannel,
      settings.opticalDensity,
      stopActive,
    ],
  );

  const pasteClipboard = async (sendImmediately = false) => {
    if (sendImmediately) engine.primeAudio();
    try {
      const clipText = await navigator.clipboard?.readText?.();
      if (clipText) {
        setBinaryDraft(null);
        setDraftText(clipText);
        pushToast("已粘贴剪贴板文本", "success");
        if (sendImmediately) {
          await startSend(clipText);
        }
        return;
      }
    } catch {
      /* fall through to rich clipboard read */
    }
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"));
          if (!imageType) continue;
          const blob = await item.getType(imageType);
          const ext = imageType.split("/")[1] ?? "png";
          await ingestFiles([new File([blob], `clipboard.${ext}`, { type: imageType })]);
          pushToast("已粘贴剪贴板图片", "success");
          return;
        }
      }
    } catch {
      /* ignore */
    }
    pushToast("无法读取剪贴板，请直接按 Cmd/Ctrl+V 粘贴", "error");
  };

  const togglePause = () => {
    if (activeTransport === "acoustic" && acousticCtrlRef.current) {
      if (paused) {
        acousticCtrlRef.current.resume();
        setPaused(false);
      } else {
        acousticCtrlRef.current.pause();
        setPaused(true);
      }
    } else if (activeTransport === "optical" && opticalCtrlRef.current) {
      if (paused) {
        opticalCtrlRef.current.resume();
        setPaused(false);
      } else {
        opticalCtrlRef.current.pause();
        setPaused(true);
      }
    }
  };

  const handleDensityChange = (nextDensity: OpticalDensityId) => {
    updateSetting("opticalDensity", nextDensity);
    const nextFps = OPTICAL_DENSITIES[nextDensity].targetFps;
    setOpticalFps(nextFps);
    if (activeTransport === "optical" && opticalCtrlRef.current) {
      void opticalCtrlRef.current.switchDensity(nextDensity);
    }
  };

  const handleFpsChange = (nextFps: number) => {
    setOpticalFps(nextFps);
    if (activeTransport === "optical" && opticalCtrlRef.current) {
      opticalCtrlRef.current.setFps(nextFps);
    }
  };

  const handleChannelSelect = (choice: ChannelChoice) => {
    if (activeTransport) stopActive();
    setSendChannel(choice);
  };

  const clearDraft = () => {
    stopActive();
    setDraftText("");
    setBinaryDraft(null);
    if (prepared) {
      engine.forgetPayload(prepared);
      setPrepared(null);
    }
    setError(null);
  };

  const acousticEta = advice.acousticEtaSec[settings.acousticProfile];
  const opticalEta = advice.opticalEtaSec[settings.opticalDensity];
  const compressionPct =
    prepared && prepared.metadata.originalBytes > 0 && prepared.metadata.compression === "deflate"
      ? Math.max(
          0,
          Math.round(
            (1 - prepared.metadata.compressedBytes / prepared.metadata.originalBytes) * 100,
          ),
        )
      : 0;

  return (
    <div
      className="relative flex flex-col gap-4"
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragActive) setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        if (e.dataTransfer.files.length > 0) {
          void ingestFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Full-area Drag Overlay */}
      {dragActive ? (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[#040b16]/80 p-6 backdrop-blur-md">
          <div className="flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-sonic/70 bg-sonic/10 px-12 py-10 text-center">
            <UploadCloud className="h-10 w-10 text-sonic" aria-hidden="true" />
            <p className="text-base font-semibold text-ink">松手即可加入发送队列</p>
            <p className="text-xs text-muted">支持图片、任意文件，拖入多个文件会自动打包为 ZIP</p>
          </div>
        </div>
      ) : null}

      {/* Smart Channel Selector Strip */}
      <div className="glass flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5">
        <div role="radiogroup" aria-label="传输通道" className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "auto", label: "智能推荐", icon: Sparkles },
              { id: "acoustic", label: "无声声波", icon: Radio },
              { id: "optical", label: "高速光码", icon: QrCode },
            ] as const
          ).map((ch) => {
            const Icon = ch.icon;
            const selected = sendChannel === ch.id;
            return (
              <button
                key={ch.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`channel-${ch.id}`}
                onClick={() => handleChannelSelect(ch.id)}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition",
                  selected
                    ? "bg-sonic/18 text-sonic-soft ring-1 ring-sonic/45"
                    : "text-muted hover:bg-white/6 hover:text-ink",
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {ch.label}
              </button>
            );
          })}
        </div>

        {/* Live ETA Comparison */}
        {estimatedBytes > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-[11px] tabular text-muted">
            {advice.acousticAllowed ? (
              <span>
                声波 <strong className="text-ink">~{formatDuration(acousticEta)}</strong>
              </span>
            ) : (
              <span className="text-amber-300/90">声波超限（&gt;4 KB）</span>
            )}
            <span aria-hidden="true" className="text-white/20">
              ·
            </span>
            <span>
              光码 <strong className="text-beacon">~{formatDuration(opticalEta)}</strong>
            </span>
            {compressionPct > 0 ? (
              <span className="chip py-0.5 text-[10px] text-emerald-300">
                已压缩 -{compressionPct}%
              </span>
            ) : null}
          </div>
        ) : (
          <span className="text-[11px] text-muted">
            ≤150 B 优先无声超声波 · 大内容自动切极速光码
          </span>
        )}
      </div>

      {/* Main 2-Column Workspace */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
        {/* Left: Composer */}
        <section className="glass flex flex-col gap-3.5 rounded-3xl p-4 md:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">准备发送内容</h2>
              {textSubkind && !binaryDraft ? (
                <span className="chip py-0.5 text-[10px] text-sonic-soft">
                  <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                  {subkindLabel(textSubkind)}
                </span>
              ) : null}
              {binaryDraft ? (
                <span className="chip py-0.5 text-[10px] text-beacon">
                  <KindIcon kind={binaryDraft.kind} className="h-3 w-3" />
                  {kindLabel(binaryDraft.kind)}
                </span>
              ) : null}
            </div>
            {(draftText || binaryDraft) ? (
              <button
                type="button"
                onClick={clearDraft}
                className="btn-ghost px-2 py-1 text-xs"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                清空
              </button>
            ) : null}
          </div>

          {binaryDraft ? (
            <div className="flex items-start gap-3 rounded-2xl border border-beacon/30 bg-beacon/8 p-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-beacon/20 text-beacon">
                {binaryDraft.kind === "bundle" ? (
                  <FolderArchive className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <KindIcon kind={binaryDraft.kind} className="h-5 w-5" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">{binaryDraft.name}</p>
                <p className="mt-0.5 text-xs tabular text-muted">
                  {kindLabel(binaryDraft.kind)} · {formatBytes(binaryDraft.size)}
                  {binaryDraft.compressedImage && binaryDraft.originalSize
                    ? `（已自 ${formatBytes(binaryDraft.originalSize)} 压缩）`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBinaryDraft(null)}
                aria-label="移除已选文件"
                className="btn-ghost h-8 w-8 rounded-xl p-0"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ) : (
            <div>
              <textarea
                id="send-textarea"
                data-testid="send-textarea"
                value={draftText}
                onChange={(e) => {
                  setDraftText(e.target.value);
                  if (prepared) {
                    engine.forgetPayload(prepared);
                    setPrepared(null);
                  }
                }}
                rows={5}
                placeholder="输入或直接 Cmd/Ctrl+V 粘贴文本、链接、验证码，或拖入图片/多个文件…"
                className="field scroll-slim resize-y px-3.5 py-3 text-sm leading-relaxed"
              />
              <div className="mt-1.5 flex items-center justify-between text-[11px] tabular text-muted">
                <span>支持全局粘贴与整页拖放多文件</span>
                <span>{formatBytes(textBytes)}</span>
              </div>
            </div>
          )}

          {/* Quick Source Picker Row */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              data-testid="btn-paste-clipboard"
              onClick={() => void pasteClipboard(false)}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
              粘贴
            </button>
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
              图片
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
              文件 / 多选
            </button>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="sr-only"
              onChange={(e) => {
                if (e.target.files?.length) void ingestFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="sr-only"
              onChange={(e) => {
                if (e.target.files?.length) void ingestFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </div>

          {/* Optional AES-256-GCM Passphrase */}
          <div className="rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3 py-2.5">
            <button
              type="button"
              onClick={() => setEncryptOpen((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-medium text-muted hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <Lock
                  className={clsx("h-3.5 w-3.5", encryptOpen && passphrase ? "text-sonic" : "text-muted")}
                  aria-hidden="true"
                />
                端到端加密口令（AES-256-GCM，可选）
              </span>
              <span className="text-[11px] text-sonic-soft">
                {encryptOpen ? "收起" : passphrase ? "已设置" : "展开"}
              </span>
            </button>
            {encryptOpen ? (
              <div className="mt-2.5">
                <input
                  type="password"
                  data-testid="send-passphrase-input"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="设置口令后，接收端必须输入相同口令才能解密"
                  autoComplete="new-password"
                  className="field h-9 px-3 text-xs"
                />
              </div>
            ) : null}
          </div>

          {/* Ultrasonic Hard Cap Notice */}
          {acousticBlocked ? (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-3.5 py-2.5 text-xs text-amber-100">
              <span className="leading-relaxed">
                当前内容约 {formatBytes(estimatedBytes)}，超过无声声波 4 KB 上限。
              </span>
              <button
                type="button"
                onClick={() => handleChannelSelect("optical")}
                className="btn-secondary shrink-0 px-3 py-1.5 text-xs"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                切换为光码
              </button>
            </div>
          ) : null}

          {/* Primary Action Buttons */}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="btn-send"
              onClick={() => void startSend()}
              disabled={preparing || acousticBlocked || (!draftText.trim() && !binaryDraft)}
              className="btn-primary h-12 flex-1 px-5 text-sm"
            >
              {preparing ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : resolvedTransport === "optical" ? (
                <QrCode className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Radio className="h-4 w-4" aria-hidden="true" />
              )}
              {preparing
                ? "正在编码…"
                : activeTransport
                  ? "重新发送"
                  : resolvedTransport === "optical"
                    ? "开始光码发送"
                    : "开始无声发送"}
            </button>

            {!draftText.trim() && !binaryDraft ? (
              <button
                type="button"
                data-testid="btn-paste-and-send"
                onClick={() => void pasteClipboard(true)}
                className="btn-secondary h-12 px-4 text-xs"
              >
                <ClipboardPaste className="h-4 w-4 text-sonic" aria-hidden="true" />
                粘贴并发送
              </button>
            ) : null}
          </div>

          {error ? (
            <p className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-xs text-rose-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {error}
            </p>
          ) : null}
        </section>

        {/* Right: Active Transmission Stage (Ultrasonic OR Optical) */}
        <section
          className={clsx(
            fullscreenQr
              ? "fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#040a14]/96 p-5 backdrop-blur-xl"
              : "glass flex flex-col justify-between gap-3.5 rounded-3xl p-4 md:p-5",
          )}
        >
          {resolvedTransport === "optical" ? (
            <>
              <div className="flex w-full max-w-xl items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusPill tone={activeTransport === "optical" ? (paused ? "warn" : "live") : "idle"}>
                    {activeTransport === "optical"
                      ? paused
                        ? "已暂停"
                        : opticalProgress?.staticMode
                          ? "单帧静态码"
                          : "光码播放中"
                      : "光码舞台就绪"}
                  </StatusPill>
                  {activeTransport === "optical" && opticalProgress?.staticMode ? (
                    <span className="chip text-[10px] text-emerald-300">无需闪烁</span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  {activeTransport === "optical" ? (
                    <span className="chip text-[10px]">
                      <Sun className="h-3 w-3 text-sonic" aria-hidden="true" />
                      常亮
                    </span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setFullscreenQr((v) => !v)}
                    aria-label={fullscreenQr ? "退出全屏光码" : "全屏放大光码"}
                    className="btn-ghost h-8 w-8 rounded-xl p-0"
                  >
                    {fullscreenQr ? (
                      <Minimize2 className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Maximize2 className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {/* Pure White High-Contrast QR Card */}
              <div
                className={clsx(
                  "qr-card mx-auto w-full",
                  fullscreenQr ? "max-w-[min(86vw,70vh)]" : "max-w-[360px]",
                )}
              >
                <canvas
                  ref={qrCanvasRef}
                  width={512}
                  height={512}
                  data-testid="qr-canvas"
                  aria-label="光码二维码画布"
                  className="qr-canvas aspect-square"
                />
              </div>

              {/* Density & FPS Controls */}
              <div className="mx-auto w-full max-w-xl space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/8 bg-[#050e1a]/60 px-3 py-2">
                  <label className="flex items-center gap-2 text-xs text-muted">
                    密度
                    <select
                      data-testid="optical-density-select"
                      aria-label="光码密度档位"
                      value={settings.opticalDensity}
                      onChange={(e) => handleDensityChange(e.target.value as OpticalDensityId)}
                      className="field h-8 w-24 px-2 text-xs"
                    >
                      {OPTICAL_DENSITY_LIST.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex items-center gap-2 text-xs text-muted">
                    帧率
                    <input
                      type="range"
                      aria-label="光码发送帧率"
                      min={4}
                      max={24}
                      step={1}
                      value={opticalFps}
                      onChange={(e) => handleFpsChange(Number(e.target.value))}
                      className="w-24 accent-beacon"
                    />
                    <span className="w-12 text-right text-[11px] tabular text-ink">
                      {opticalFps} fps
                    </span>
                  </label>
                </div>

                <div
                  data-testid="send-progress"
                  aria-live="polite"
                  className="rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3 py-2.5 text-xs tabular text-muted"
                >
                  {activeTransport === "optical" && opticalProgress ? (
                    opticalProgress.staticMode ? (
                      <p className="text-emerald-300">
                        单帧静态码 · QR v{opticalProgress.qrVersion} · 接收端扫码即刻完成
                      </p>
                    ) : (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span>
                            帧 {opticalProgress.frameIndex + 1}/{opticalProgress.frameCount} · 第{" "}
                            {opticalProgress.cycle + 1} 轮
                          </span>
                          <span>
                            QR v{opticalProgress.qrVersion} · {opticalProgress.actualFps} fps
                          </span>
                        </div>
                        <ProgressBar
                          className="mt-2"
                          value={opticalProgress.frameIndex + 1}
                          max={opticalProgress.frameCount}
                          label="光码发送进度"
                          tone="beacon"
                        />
                      </>
                    )
                  ) : (
                    <p>让接收端相机对准屏幕即可；Base45 字母数字模式 + RaptorQ 喷泉容错。</p>
                  )}
                </div>

                {activeTransport === "optical" ? (
                  <div className="flex gap-2">
                    {!opticalProgress?.staticMode ? (
                      <button
                        type="button"
                        onClick={togglePause}
                        className="btn-secondary h-10 flex-1 text-xs"
                      >
                        {paused ? (
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        {paused ? "继续" : "暂停"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="btn-stop"
                      onClick={stopActive}
                      className="btn-secondary h-10 flex-1 border-rose-400/35 text-xs text-rose-200 hover:bg-rose-400/15"
                    >
                      <Square className="h-3.5 w-3.5" aria-hidden="true" />
                      停止发送
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              {/* Ultrasonic TX Stage */}
              <div className="flex items-center justify-between gap-2">
                <StatusPill tone={activeTransport === "acoustic" ? (paused ? "warn" : "live") : "idle"}>
                  {activeTransport === "acoustic"
                    ? paused
                      ? "已暂停"
                      : "无声超声波发送中"
                    : "无声超声波就绪"}
                </StatusPill>
                <span className="chip text-[10px]">
                  {(() => {
                    const bw = profileBandwidthHz(ACOUSTIC_PROFILES[settings.acousticProfile]);
                    return `${(bw.minHz / 1000).toFixed(1)}–${(bw.maxHz / 1000).toFixed(1)} kHz`;
                  })()}
                </span>
              </div>

              {/* Animated Silent Wave Visualizer */}
              <div className="flex flex-col items-center justify-center rounded-2xl border border-white/8 bg-[#050e1a]/65 px-4 py-6">
                <div
                  className="waveform w-full max-w-xs"
                  data-active={String(activeTransport === "acoustic" && !paused)}
                  aria-hidden="true"
                >
                  {WAVE_BAR_DELAYS.map((delay, idx) => (
                    <span
                      key={idx}
                      className="wave-bar"
                      style={{ animationDelay: `${delay}s` }}
                    />
                  ))}
                </div>
                <p className="mt-3 text-center text-xs text-muted">
                  {activeTransport === "acoustic"
                    ? "正在发送人耳不可闻超声波（17.5 kHz 以下衰减 ≥70 dBc），请保持扬声器未被遮挡。"
                    : "短文本/链接/验证码可直接无声发送，接收端无需对准镜头。"}
                </p>
              </div>

              {/* Ultrasonic Profile & Safe Volume Controls */}
              <div className="space-y-2.5 rounded-2xl border border-white/8 bg-[#050e1a]/55 p-3">
                <label className="flex items-center justify-between gap-2 text-xs text-muted">
                  <span>超声波档位</span>
                  <select
                    aria-label="无声超声波档位"
                    value={settings.acousticProfile}
                    disabled={activeTransport === "acoustic"}
                    onChange={(e) =>
                      updateSetting("acousticProfile", e.target.value as AcousticProfileId)
                    }
                    className="field h-8 w-48 px-2 text-xs"
                  >
                    {ACOUSTIC_PROFILE_ITEMS.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex items-center justify-between gap-3 text-xs text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <Volume2 className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
                    发射电平（防互调失真上限 25）
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      aria-label="超声波安全发射电平"
                      min={MIN_SAFE_VOLUME}
                      max={MAX_SAFE_VOLUME}
                      step={1}
                      disabled={activeTransport === "acoustic"}
                      value={settings.acousticVolume}
                      onChange={(e) => updateSetting("acousticVolume", Number(e.target.value))}
                      className="w-24 accent-sonic"
                    />
                    <span className="w-7 text-right tabular text-ink">
                      {settings.acousticVolume}
                    </span>
                  </div>
                </label>

                <label className="flex items-center justify-between text-xs text-muted">
                  <span>持续循环发送（默认发送 2 遍自动结束）</span>
                  <input
                    type="checkbox"
                    checked={settings.acousticLoop}
                    disabled={activeTransport === "acoustic"}
                    onChange={(e) => updateSetting("acousticLoop", e.target.checked)}
                    className="h-4 w-4 accent-sonic"
                  />
                </label>
              </div>

              {/* Progress + Stop */}
              <div
                data-testid="send-progress"
                aria-live="polite"
                className="rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3 py-2.5 text-xs tabular text-muted"
              >
                {activeTransport === "acoustic" && acousticProgress ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span>
                        {acousticProgress.singleFrame
                          ? `第 ${acousticProgress.cycle + 1}${acousticProgress.totalCycles ? `/${acousticProgress.totalCycles}` : ""} 遍突发`
                          : `水滴 ${acousticProgress.frameIndex + 1}/${acousticProgress.frameCount} · 第 ${acousticProgress.cycle + 1} 轮`}
                      </span>
                      <span>
                        已发 {formatDuration(acousticProgress.elapsedSec)} / 约{" "}
                        {formatDuration(acousticProgress.estimatedSec)}
                      </span>
                    </div>
                    <ProgressBar
                      className="mt-2"
                      value={acousticProgress.elapsedSec}
                      max={Math.max(acousticProgress.estimatedSec, 0.5)}
                      label="超声波发送进度"
                    />
                  </>
                ) : (
                  <p>
                    当前档位：{ACOUSTIC_PROFILES[settings.acousticProfile].label} · 建议设备间距
                    0.3–1.5 m。
                  </p>
                )}
              </div>

              {activeTransport === "acoustic" ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={togglePause}
                    className="btn-secondary h-10 flex-1 text-xs"
                  >
                    {paused ? (
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {paused ? "继续" : "暂停"}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-stop"
                    onClick={stopActive}
                    className="btn-secondary h-10 flex-1 border-rose-400/35 text-xs text-rose-200 hover:bg-rose-400/15"
                  >
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    停止发送
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

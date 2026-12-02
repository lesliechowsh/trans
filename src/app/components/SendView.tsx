import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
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
  Square,
  UploadCloud,
  X,
} from "lucide-react";
import clsx from "clsx";
import { defaultDecisionEngine } from "../../core/decision";
import type { BundleFileInput } from "../../core/pipeline";
import * as engine from "../engine";
import {
  pauseAcousticReceiveForPlayback,
  resumeAcousticReceiveAfterPlayback,
} from "../receive-service";
import { useAppStore } from "../store";
import type {
  AcousticSendController,
  AcousticTxProgress,
  OpticalSendController,
  OpticalTxProgress,
  PreparedSendPayload,
  TextSubkind,
  TransportKind,
} from "../types";
import { useObjectUrl } from "../useObjectUrl";
import {
  bytesToBlob,
  estimateOpticalSeconds,
  formatBytes,
  formatDuration,
  kindLabel,
  subkindLabel,
} from "../util";
import { KindIcon, ProgressBar, StatusPill } from "./ui";

interface ImageVariant {
  readonly data: Uint8Array;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
}

interface SelectedBinaryDraft {
  readonly kind: "image" | "file" | "bundle";
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly originalSize?: number;
  readonly compressedImage?: boolean;
  readonly imageMode?: "fast" | "original";
  readonly fastImage?: ImageVariant;
  readonly originalImage?: ImageVariant;
  readonly originalTooLarge?: boolean;
  readonly lossyConfirmed?: boolean;
  readonly data?: Uint8Array;
  readonly files?: readonly BundleFileInput[];
}

interface SendingPreviewProps {
  readonly text: string;
  readonly subkind: TextSubkind | null;
  readonly binary: SelectedBinaryDraft | null;
  readonly encrypted: boolean;
  readonly bytes: number;
}

const PREVIEW_EXPAND_THRESHOLD = 90;

function SendingPreview({ text, subkind, binary, encrypted, bytes }: SendingPreviewProps) {
  const [expanded, setExpanded] = useState(false);

  const imageBlob = useMemo(() => {
    if (binary?.kind === "image" && binary.data) {
      return bytesToBlob(binary.data, binary.mime);
    }
    return undefined;
  }, [binary]);
  const imageUrl = useObjectUrl(imageBlob);

  if (binary) {
    return (
      <div
        data-testid="sending-preview"
        className="flex w-full items-center gap-3 rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3.5 py-2.5 text-left"
      >
        {binary.kind === "image" && imageUrl ? (
          <img
            src={imageUrl}
            alt={binary.name}
            className="h-12 w-12 shrink-0 rounded-xl border border-white/10 object-cover"
          />
        ) : (
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/6 text-beacon">
            {binary.kind === "bundle" ? (
              <FolderArchive className="h-5 w-5" aria-hidden="true" />
            ) : (
              <KindIcon kind={binary.kind} className="h-5 w-5" />
            )}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <p className="truncate text-xs font-semibold text-ink">{binary.name}</p>
            {encrypted ? (
              <Lock className="h-3 w-3 shrink-0 text-sonic" aria-label="已加密" />
            ) : null}
          </div>
          <p className="mt-0.5 text-[11px] tabular text-muted">
            {kindLabel(binary.kind)} · {formatBytes(binary.size)}
          </p>
        </div>
      </div>
    );
  }

  const label = subkind && subkind !== "text" ? subkindLabel(subkind) : "文字";
  const canToggleExpand = text.length > PREVIEW_EXPAND_THRESHOLD;

  return (
    <div
      data-testid="sending-preview"
      className="w-full rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3.5 py-2.5 text-left"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] text-muted">
          <KindIcon kind="text" className="h-3.5 w-3.5 text-sonic-soft" />
          <span className="font-medium text-ink/85">{label}</span>
          <span>·</span>
          <span className="tabular">{formatBytes(bytes)}</span>
          {encrypted ? (
            <Lock className="h-3 w-3 text-sonic" aria-label="已加密" />
          ) : null}
        </div>
        {canToggleExpand ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] font-medium text-sonic-soft hover:underline"
          >
            {expanded ? "收起" : "展开"}
          </button>
        ) : null}
      </div>
      <p
        className={clsx(
          "mt-1.5 break-all whitespace-pre-wrap text-xs leading-relaxed text-ink/90",
          !expanded && "line-clamp-3",
        )}
      >
        {text}
      </p>
    </div>
  );
}

const WAVE_BAR_DELAYS = [
  0, 0.12, 0.24, 0.08, 0.36, 0.18, 0.44, 0.04, 0.28, 0.16, 0.4, 0.22, 0.1, 0.32, 0.06, 0.26,
];

export function SendView() {
  const sendChannel = useAppStore((state) => state.sendChannel);
  const setSendChannel = useAppStore((state) => state.setSendChannel);
  const draftText = useAppStore((state) => state.draftText);
  const setDraftText = useAppStore((state) => state.setDraftText);
  const settings = useAppStore((state) => state.settings);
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
  const [acknowledged, setAcknowledged] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [acousticProgress, setAcousticProgress] = useState<AcousticTxProgress | null>(null);
  const [opticalProgress, setOpticalProgress] = useState<OpticalTxProgress | null>(null);
  const [fullscreenQr, setFullscreenQr] = useState(false);

  const acousticCtrlRef = useRef<AcousticSendController | null>(null);
  const opticalCtrlRef = useRef<OpticalSendController | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingOpticalRef = useRef<PreparedSendPayload | null>(null);

  const textBytes = useMemo(() => new TextEncoder().encode(draftText).byteLength, [draftText]);
  const textSubkind = useMemo(
    () => (draftText.trim().length > 0 ? engine.classifyText(draftText) : null),
    [draftText],
  );

  const estimatedBytes = useMemo(() => {
    if (binaryDraft) return binaryDraft.size;
    return textBytes;
  }, [binaryDraft, textBytes]);

  const isEncrypted = encryptOpen && passphrase.length > 0;
  const composerDecision = useMemo(
    () =>
      defaultDecisionEngine.decide({
        kind: binaryDraft?.kind ?? "text",
        rawBytes: binaryDraft ? (binaryDraft.originalSize ?? binaryDraft.size) : textBytes,
        name: binaryDraft?.name,
        mime: binaryDraft?.mime,
        bytes: binaryDraft?.data?.subarray(0, 64),
        encrypted: isEncrypted,
        preferredChannel: sendChannel,
        viewportWidthPx: typeof window !== "undefined" ? window.innerWidth : undefined,
        autoCompressLossy: settings.autoCompress,
        userImageMode: binaryDraft?.imageMode,
        lossyConfirmed: binaryDraft?.lossyConfirmed,
      }),
    [binaryDraft, textBytes, isEncrypted, sendChannel, settings.autoCompress],
  );

  const acousticTooLarge = !composerDecision.transport.acousticAllowed;
  const selectedTransport: TransportKind = activeTransport ?? composerDecision.transport.selected;
  const needsLossyConfirm = binaryDraft !== null && !composerDecision.lossy.allowSend;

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
    setAcknowledged(false);
    setPaused(false);
    setFullscreenQr(false);
    if (hadAcoustic) {
      resumeAcousticReceiveAfterPlayback();
    }
  }, []);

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

  const launchOptical = useCallback(
    async (payload: PreparedSendPayload) => {
      const canvas = qrCanvasRef.current;
      if (!canvas) {
        pendingOpticalRef.current = payload;
        setAcknowledged(false);
        setActiveTransport("optical");
        return;
      }
      pendingOpticalRef.current = null;
      setError(null);
      setAcknowledged(false);
      setOpticalProgress(null);
      try {
        const ctrl = await engine.startOpticalSend(canvas, payload, {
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

  // Fulfill optical launch as soon as active sending canvas mounts
  useEffect(() => {
    const pending = pendingOpticalRef.current;
    if (!pending || activeTransport !== "optical" || !qrCanvasRef.current) return;
    pendingOpticalRef.current = null;
    void launchOptical(pending);
  }, [activeTransport, launchOptical]);

  const launchAcoustic = useCallback(
    async (payload: PreparedSendPayload) => {
      setError(null);
      setAcknowledged(false);
      setAcousticProgress(null);
      pauseAcousticReceiveForPlayback();
      try {
        const ctrl = await engine.startAcousticSend(payload, {
          onProgress: (p) => setAcousticProgress(p),
          onAcknowledged: () => {
            acousticCtrlRef.current = null;
            setActiveTransport(null);
            setPaused(false);
            setAcknowledged(true);
            resumeAcousticReceiveAfterPlayback();
            pushToast("对方已收到", "success");
          },
          onEnded: () => {
            acousticCtrlRef.current = null;
            setActiveTransport(null);
            setPaused(false);
            resumeAcousticReceiveAfterPlayback();
            pushToast("本轮发送已结束", "info");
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
    [pushToast],
  );

  const ingestFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const totalRaw = files.reduce((acc, f) => acc + f.size, 0);
      if (files.length > 1) {
        const bundlePolicy = defaultDecisionEngine.decideLossyPolicy({
          kind: "bundle",
          rawBytes: totalRaw,
          name: "sonicdrop-bundle.zip",
          mime: "application/zip",
        });
        if (!bundlePolicy.allowSend) {
          pushToast("多文件总大小过大，请控制在 4 MB 以内", "error");
          return;
        }
      }

      stopActive();
      setError(null);
      setPreparing(true);
      try {
        if (files.length === 1) {
          const file = files[0]!;
          const initialKind = file.type.startsWith("image/") ? "image" : "file";
          let headerBytes: Uint8Array | undefined;
          if (file.size > 0 && typeof file.slice === "function") {
            const slice = file.slice(0, Math.min(256, file.size));
            if (typeof slice.arrayBuffer === "function") {
              headerBytes = await slice
                .arrayBuffer()
                .then((buf) => new Uint8Array(buf))
                .catch(() => undefined);
            }
          }
          const ingestDecision = defaultDecisionEngine.decide({
            kind: initialKind,
            rawBytes: file.size,
            name: file.name,
            mime: file.type || undefined,
            bytes: headerBytes,
            autoCompressLossy: settings.autoCompress,
          });

          if (ingestDecision.lossy.status === "rejected") {
            pushToast(
              ingestDecision.format.isRasterImage
                ? "图片超过 25 MB 上限，暂不支持发送"
                : "文件超过 4 MB 上限，暂不支持发送",
              "error",
            );
            return;
          }

          if (ingestDecision.format.isRasterImage) {
            const originalTooLarge = !ingestDecision.lossy.originalAllowed;
            const [compressed, rawOriginal] = await Promise.all([
              engine.compressImageFile(file),
              originalTooLarge
                ? Promise.resolve(null)
                : file.arrayBuffer().then((buf) => new Uint8Array(buf)),
            ]);
            if (compressed.size > defaultDecisionEngine.thresholds.maxMessageBytes) {
              pushToast("压缩后仍超过 4 MB 上限，请换一张更小的图片", "error");
              return;
            }
            const fastVariant: ImageVariant = {
              data: compressed.data,
              name: compressed.name,
              mime: compressed.mime,
              size: compressed.size,
            };
            const originalVariant: ImageVariant | undefined = rawOriginal
              ? {
                  data: rawOriginal,
                  name: file.name,
                  mime: file.type || ingestDecision.format.mime || "application/octet-stream",
                  size: rawOriginal.byteLength,
                }
              : undefined;
            const useFast = ingestDecision.lossy.defaultMode === "fast" || !originalVariant;
            const active = useFast ? fastVariant : originalVariant;
            const lossyConfirmed = !ingestDecision.lossy.requiresExplicitConfirm && useFast;
            setBinaryDraft({
              kind: "image",
              name: active.name,
              mime: active.mime,
              size: active.size,
              originalSize: file.size,
              compressedImage: useFast && compressed.compressed,
              imageMode: useFast ? "fast" : "original",
              fastImage: fastVariant,
              originalImage: originalVariant,
              originalTooLarge,
              lossyConfirmed,
              data: active.data,
            });
          } else {
            const data = new Uint8Array(await file.arrayBuffer());
            setBinaryDraft({
              kind: ingestDecision.format.category === "svg" ? "image" : "file",
              name: file.name,
              mime: file.type || ingestDecision.format.mime || "application/octet-stream",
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

  // Global paste listener while SendView is mounted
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
        setAcknowledged(false);
        setBinaryDraft(null);
        setDraftText(text);
        pushToast("已从剪贴板粘贴", "success");
      }
    };

    window.addEventListener("paste", onGlobalPaste);
    return () => window.removeEventListener("paste", onGlobalPaste);
  }, [ingestFiles, pushToast, setDraftText]);

  const startSend = useCallback(
    async (overrideText?: string) => {
      const effectiveText = overrideText !== undefined ? overrideText : draftText;
      const hasBinary = overrideText === undefined && binaryDraft !== null;
      if (hasBinary && !composerDecision.lossy.allowSend) {
        pushToast("请先确认改为压缩图发送", "info");
        return;
      }
      if (!hasBinary && !effectiveText.trim()) {
        pushToast("请先输入文字、粘贴剪贴板或选择文件", "info");
        return;
      }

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
            throw new Error("未找到待发送的内容");
          }
        } else {
          // Omit default filename for plain text so compact acoustic fast-path applies cleanly.
          nextPrepared = await engine.preparePayload(
            { kind: "text", text: effectiveText },
            packOpts,
          );
        }

        if (prepared && prepared.id !== nextPrepared.id) {
          engine.forgetPayload(prepared);
        }
        setPrepared(nextPrepared);

        const postPackTransport = defaultDecisionEngine.decideTransport({
          kind: nextPrepared.metadata.kind,
          rawBytes: nextPrepared.metadata.originalBytes,
          wireBytes: nextPrepared.metadata.compressedBytes,
          name: nextPrepared.metadata.name,
          mime: nextPrepared.metadata.mime,
          encrypted: nextPrepared.metadata.encrypted,
          preferredChannel: sendChannel,
          viewportWidthPx: typeof window !== "undefined" ? window.innerWidth : undefined,
        });

        if (sendChannel === "acoustic" && !postPackTransport.acousticAllowed) {
          pushToast("内容较大，已自动使用扫码传", "info");
          setSendChannel("optical");
          await launchOptical(nextPrepared);
        } else if (postPackTransport.selected === "acoustic") {
          await launchAcoustic(nextPrepared);
        } else {
          await launchOptical(nextPrepared);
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
      composerDecision.lossy.allowSend,
      draftText,
      encryptOpen,
      launchAcoustic,
      launchOptical,
      passphrase,
      prepared,
      pushToast,
      sendChannel,
      setSendChannel,
      stopActive,
    ],
  );

  const switchActiveToOptical = async () => {
    const current = preparedRef.current;
    stopActive();
    setSendChannel("optical");
    if (current) {
      await launchOptical(current);
    }
  };

  const pasteClipboard = async (sendImmediately = false) => {
    if (sendImmediately) engine.primeAudio();
    try {
      const clipText = await navigator.clipboard?.readText?.();
      if (clipText) {
        setAcknowledged(false);
        setBinaryDraft(null);
        setDraftText(clipText);
        pushToast("已粘贴剪贴板文字", "success");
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
    pushToast("无法读取剪贴板，请直接粘贴到输入框", "error");
  };

  const togglePause = () => {
    if (activeTransport === "optical" && opticalCtrlRef.current) {
      if (paused) {
        opticalCtrlRef.current.resume();
        setPaused(false);
      } else {
        opticalCtrlRef.current.pause();
        setPaused(true);
      }
    }
  };

  const handleChannelPick = (choice: TransportKind) => {
    if (choice === "acoustic" && acousticTooLarge) {
      pushToast("内容较大，已自动使用扫码传", "info");
      setSendChannel("optical");
      return;
    }
    setSendChannel(choice);
  };

  const handleImageModePick = (mode: "fast" | "original") => {
    setBinaryDraft((prev) => {
      if (!prev || prev.kind !== "image") return prev;
      if (mode === "original" && (!prev.originalImage || prev.originalTooLarge)) return prev;
      const target = mode === "fast" ? prev.fastImage : prev.originalImage;
      if (!target) return prev;
      return {
        ...prev,
        imageMode: mode,
        lossyConfirmed: mode === "fast" ? true : prev.lossyConfirmed,
        name: target.name,
        mime: target.mime,
        size: target.size,
        data: target.data,
        compressedImage: mode === "fast" && prev.originalSize !== undefined && target.size < prev.originalSize,
      };
    });
    if (prepared) {
      engine.forgetPayload(prepared);
      setPrepared(null);
    }
  };

  const confirmLossyImage = () => {
    setBinaryDraft((prev) => {
      if (!prev || prev.kind !== "image" || !prev.fastImage) return prev;
      return {
        ...prev,
        imageMode: "fast",
        lossyConfirmed: true,
        name: prev.fastImage.name,
        mime: prev.fastImage.mime,
        size: prev.fastImage.size,
        data: prev.fastImage.data,
        compressedImage:
          prev.originalSize !== undefined && prev.fastImage.size < prev.originalSize,
      };
    });
    if (prepared) {
      engine.forgetPayload(prepared);
      setPrepared(null);
    }
  };

  const clearDraft = () => {
    stopActive();
    setAcknowledged(false);
    setDraftText("");
    setBinaryDraft(null);
    setSendChannel("auto");
    if (prepared) {
      engine.forgetPayload(prepared);
      setPrepared(null);
    }
    setError(null);
  };

  const previewText = draftText || prepared?.textPreview || "";
  const previewSubkind = textSubkind ?? prepared?.subkind ?? null;
  const previewBytes =
    binaryDraft?.size ??
    (previewText ? new TextEncoder().encode(previewText).byteLength : prepared?.metadata.originalBytes ?? 0);

  const acousticRoundNumber = (acousticProgress?.cycle ?? 0) + 1;
  const waitingForAck = acousticProgress?.phase === "waiting-ack";
  const roundDuration = Math.max(acousticProgress?.roundDurationSec ?? acousticProgress?.estimatedSec ?? 1, 0.5);
  const roundElapsed = acousticProgress?.roundElapsedSec ?? acousticProgress?.elapsedSec ?? 0;

  return (
    <div
      className="relative mx-auto flex w-full max-w-xl flex-col gap-4"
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
            <p className="text-base font-semibold text-ink">松手即可添加</p>
            <p className="text-xs text-muted">支持图片与任意文件，多选会自动打包</p>
          </div>
        </div>
      ) : null}

      {/* STATE C: Confirmed Delivered via Silent ACK */}
      {activeTransport === null && acknowledged ? (
        <section
          data-testid="send-acknowledged"
          className="glass flex flex-col items-center gap-4 rounded-3xl border border-emerald-400/30 p-6 text-center"
        >
          <div className="flex h-16 w-16 items-center justify-center rounded-full border border-emerald-400/40 bg-emerald-400/15 text-emerald-300 shadow-[0_0_40px_-8px_rgba(52,211,153,0.6)]">
            <CheckCircle2 className="h-8 w-8" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-emerald-200">对方已收到</h2>
            <p className="mt-1 text-xs text-muted">已收到对方确认，本次声音发送已自动停止</p>
          </div>

          <SendingPreview
            text={previewText}
            subkind={previewSubkind}
            binary={binaryDraft}
            encrypted={isEncrypted}
            bytes={previewBytes}
          />

          <button
            type="button"
            data-testid="btn-send-next"
            onClick={clearDraft}
            className="btn-primary h-12 w-full px-5 text-sm"
          >
            继续发送下一条
          </button>
        </section>
      ) : activeTransport === null ? (
        /* STATE A: Clean Composer (NO pre-send QR canvas!) */
        <section className="glass flex flex-col gap-4 rounded-3xl p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">要发什么？</h2>
              {textSubkind && textSubkind !== "text" && !binaryDraft ? (
                <span className="chip py-0.5 text-[10px] text-sonic-soft">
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
            <div className="flex flex-col gap-3 rounded-2xl border border-beacon/30 bg-beacon/8 p-3.5">
              <div className="flex items-start gap-3">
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
                    {binaryDraft.kind === "image" &&
                    binaryDraft.imageMode === "fast" &&
                    binaryDraft.originalSize &&
                    binaryDraft.size < binaryDraft.originalSize
                      ? `${formatBytes(binaryDraft.originalSize)} → ${formatBytes(binaryDraft.size)} · 约 ${formatDuration(estimateOpticalSeconds(binaryDraft.size))}`
                      : `${kindLabel(binaryDraft.kind)} · ${formatBytes(binaryDraft.size)} · 约 ${formatDuration(estimateOpticalSeconds(binaryDraft.size))}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setBinaryDraft(null)}
                  aria-label="移除文件"
                  className="btn-ghost h-8 w-8 rounded-xl p-0"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              {binaryDraft.kind === "image" && binaryDraft.fastImage ? (
                binaryDraft.originalTooLarge ? (
                  <div
                    data-testid="lossy-confirm-banner"
                    className={clsx(
                      "flex flex-col gap-2.5 rounded-xl border px-3 py-2.5 text-xs leading-relaxed",
                      binaryDraft.lossyConfirmed
                        ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
                        : "border-amber-400/35 bg-amber-400/10 text-amber-100",
                    )}
                  >
                    {binaryDraft.lossyConfirmed ? (
                      <p data-testid="lossy-notice">
                        已确认使用压缩图发送（有损 · 约 {formatBytes(binaryDraft.fastImage.size)}，约{" "}
                        {formatDuration(estimateOpticalSeconds(binaryDraft.fastImage.size))}）
                      </p>
                    ) : (
                      <>
                        <p>
                          原图（{formatBytes(binaryDraft.originalSize ?? 0)}）超过单次 4 MB 上限，无法原样传输。可改为压缩图发送（约{" "}
                          {formatBytes(binaryDraft.fastImage.size)}，会缩小尺寸并降低画质）。
                        </p>
                        <button
                          type="button"
                          data-testid="btn-confirm-lossy"
                          onClick={confirmLossyImage}
                          className="btn-secondary w-full border-amber-300/40 bg-amber-400/15 py-2 text-xs font-semibold text-amber-100 hover:bg-amber-400/25"
                        >
                          确认改为压缩图发送
                        </button>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <div
                      role="radiogroup"
                      aria-label="图片发送方式"
                      className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/8 bg-[#050e1a]/55 p-1"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={binaryDraft.imageMode === "original"}
                        data-testid="img-mode-original"
                        onClick={() => handleImageModePick("original")}
                        className={clsx(
                          "flex flex-col items-center rounded-lg px-2 py-1.5 text-xs font-medium transition",
                          binaryDraft.imageMode === "original"
                            ? "bg-beacon/20 text-beacon ring-1 ring-beacon/45"
                            : "text-muted hover:bg-white/5 hover:text-ink",
                        )}
                      >
                        <span>原图（无损）</span>
                        <span className="mt-0.5 text-[10px] font-normal tabular opacity-80">
                          {formatBytes(binaryDraft.originalSize ?? binaryDraft.size)} · 约{" "}
                          {formatDuration(
                            estimateOpticalSeconds(binaryDraft.originalSize ?? binaryDraft.size),
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={binaryDraft.imageMode === "fast"}
                        data-testid="img-mode-fast"
                        onClick={() => handleImageModePick("fast")}
                        className={clsx(
                          "flex flex-col items-center rounded-lg px-2 py-1.5 text-xs font-medium transition",
                          binaryDraft.imageMode === "fast"
                            ? "bg-amber-400/18 text-amber-200 ring-1 ring-amber-400/45"
                            : "text-muted hover:bg-white/5 hover:text-ink",
                        )}
                      >
                        <span>压缩加速（会降画质）</span>
                        <span className="mt-0.5 text-[10px] font-normal tabular opacity-80">
                          → {formatBytes(binaryDraft.fastImage.size)} · 约{" "}
                          {formatDuration(estimateOpticalSeconds(binaryDraft.fastImage.size))}
                        </span>
                      </button>
                    </div>
                    {binaryDraft.imageMode === "fast" ? (
                      <p
                        data-testid="lossy-notice"
                        className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-1.5 text-[11px] text-amber-100"
                      >
                        已选压缩加速：将缩小尺寸并降低画质以加快传输
                      </p>
                    ) : null}
                  </div>
                )
              ) : null}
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
                placeholder="输入或粘贴文字、链接，或直接拖入图片与文件"
                className="field scroll-slim resize-y px-3.5 py-3 text-sm leading-relaxed"
              />
              {estimatedBytes > 0 ? (
                <div className="mt-1.5 flex justify-end text-[11px] tabular text-muted">
                  {formatBytes(estimatedBytes)}
                </div>
              ) : null}
            </div>
          )}

          {/* Compact Input Actions */}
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
              文件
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

          {/* Optional Password Accordion */}
          <div className="rounded-2xl border border-white/8 bg-[#050e1a]/50 px-3 py-2.5">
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
                设置提取密码（可选）
              </span>
              <span className="text-[11px] text-sonic-soft">
                {encryptOpen ? "收起" : passphrase ? "已设置" : "添加"}
              </span>
            </button>
            {encryptOpen ? (
              <div className="mt-2.5">
                <input
                  type="password"
                  data-testid="send-passphrase-input"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="接收方需要输入相同密码才能查看"
                  autoComplete="new-password"
                  className="field h-9 px-3 text-xs"
                />
              </div>
            ) : null}
          </div>

          {/* Clean 2-Button Transport Picker */}
          <div
            role="radiogroup"
            aria-label="发送方式"
            className="grid grid-cols-2 gap-2 rounded-2xl border border-white/8 bg-[#050e1a]/55 p-1.5"
          >
            <button
              type="button"
              role="radio"
              aria-checked={selectedTransport === "acoustic"}
              data-testid="channel-acoustic"
              onClick={() => handleChannelPick("acoustic")}
              className={clsx(
                "flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-semibold transition",
                selectedTransport === "acoustic"
                  ? "bg-sonic/18 text-sonic-soft ring-1 ring-sonic/45"
                  : "text-muted hover:bg-white/5 hover:text-ink",
              )}
            >
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              声音传
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={selectedTransport === "optical"}
              data-testid="channel-optical"
              onClick={() => handleChannelPick("optical")}
              className={clsx(
                "flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-semibold transition",
                selectedTransport === "optical"
                  ? "bg-beacon/20 text-beacon ring-1 ring-beacon/45"
                  : "text-muted hover:bg-white/5 hover:text-ink",
              )}
            >
              <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
              扫码传
            </button>
          </div>

          {/* Primary CTA */}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="btn-send"
              onClick={() => void startSend()}
              disabled={preparing || needsLossyConfirm || (!draftText.trim() && !binaryDraft)}
              className="btn-primary h-12 flex-1 px-5 text-sm"
            >
              {preparing ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : selectedTransport === "optical" ? (
                <QrCode className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Radio className="h-4 w-4" aria-hidden="true" />
              )}
              {preparing
                ? "正在准备…"
                : selectedTransport === "optical"
                  ? "生成二维码发送"
                  : "声音发送"}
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
      ) : activeTransport === "optical" ? (
        /* STATE B1: Active Optical Sending Card */
        <section
          className={clsx(
            fullscreenQr
              ? "fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#040a14]/96 p-5 backdrop-blur-xl"
              : "glass flex flex-col items-center gap-4 rounded-3xl p-5",
          )}
        >
          <div className="flex w-full max-w-md items-center justify-between gap-2">
            <StatusPill tone={paused ? "warn" : "live"}>
              {paused ? "已暂停" : opticalProgress?.staticMode ? "二维码已生成" : "正在播放二维码"}
            </StatusPill>
            <button
              type="button"
              onClick={() => setFullscreenQr((v) => !v)}
              aria-label={fullscreenQr ? "退出全屏" : "全屏放大"}
              className="btn-ghost h-8 w-8 rounded-xl p-0"
            >
              {fullscreenQr ? (
                <Minimize2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>

          {!fullscreenQr ? (
            <div className="w-full max-w-md">
              <SendingPreview
                text={previewText}
                subkind={previewSubkind}
                binary={binaryDraft}
                encrypted={isEncrypted}
                bytes={previewBytes}
              />
            </div>
          ) : null}

          <div
            className={clsx(
              "qr-card mx-auto w-full",
              fullscreenQr ? "max-w-[min(86vw,70vh)]" : "max-w-[340px]",
            )}
          >
            <canvas
              ref={qrCanvasRef}
              width={512}
              height={512}
              data-testid="qr-canvas"
              aria-label="发送二维码"
              className="qr-canvas aspect-square"
            />
          </div>

          <div
            data-testid="send-progress"
            aria-live="polite"
            className="w-full max-w-md rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3.5 py-2.5 text-center text-xs tabular text-muted"
          >
            {opticalProgress ? (
              opticalProgress.staticMode ? (
                <p className="text-emerald-300">用另一台设备扫码即可接收</p>
              ) : (
                <>
                  <p>
                    正在播放二维码（第 {opticalProgress.frameIndex + 1}/{opticalProgress.frameCount} 帧）· 保持镜头对准
                  </p>
                  <ProgressBar
                    className="mt-2"
                    value={opticalProgress.frameIndex + 1}
                    max={opticalProgress.frameCount}
                    label="发送进度"
                    tone="beacon"
                  />
                </>
              )
            ) : (
              <p>正在生成二维码…</p>
            )}
          </div>

          <div className="flex w-full max-w-md gap-2">
            {opticalProgress && !opticalProgress.staticMode ? (
              <button
                type="button"
                onClick={togglePause}
                className="btn-secondary h-11 flex-1 text-xs"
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
              className="btn-secondary h-11 flex-1 border-rose-400/35 text-xs text-rose-200 hover:bg-rose-400/15"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              停止发送
            </button>
          </div>
        </section>
      ) : (
        /* STATE B2: Active Silent Acoustic Sending Card */
        <section className="glass flex flex-col items-center gap-4 rounded-3xl p-6">
          <StatusPill tone="live">
            {waitingForAck ? "等待对方确认" : "静音发送中"}
          </StatusPill>

          <SendingPreview
            text={previewText}
            subkind={previewSubkind}
            binary={binaryDraft}
            encrypted={isEncrypted}
            bytes={previewBytes}
          />

          <div className="flex w-full flex-col items-center justify-center rounded-2xl border border-white/8 bg-[#050e1a]/65 px-4 py-6">
            <div className="waveform w-full max-w-xs" data-active="true" aria-hidden="true">
              {WAVE_BAR_DELAYS.map((delay, idx) => (
                <span
                  key={idx}
                  className="wave-bar"
                  style={{ animationDelay: `${delay}s` }}
                />
              ))}
            </div>
          </div>

          <div
            data-testid="send-progress"
            aria-live="polite"
            className="w-full rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3.5 py-2.5 text-center text-xs tabular text-muted"
          >
            <p className="font-medium text-ink/90">
              {waitingForAck
                ? "正在等待对方确认…"
                : `正在静音发送 · 第 ${acousticRoundNumber} 轮`}
            </p>
            <ProgressBar
              className="mt-2.5"
              value={waitingForAck ? roundDuration : roundElapsed}
              max={roundDuration}
              label="本轮发送进度"
            />
            <p className="mt-2 text-[11px] text-muted">
              靠近另一台设备即可自动接收 · 收到后会自动停止或手动停止
            </p>
          </div>

          <div className="flex w-full gap-2">
            <button
              type="button"
              onClick={() => void switchActiveToOptical()}
              className="btn-secondary h-11 flex-1 text-xs"
            >
              <ArrowRightLeft className="h-3.5 w-3.5 text-beacon" aria-hidden="true" />
              改用扫码传
            </button>
            <button
              type="button"
              data-testid="btn-stop"
              onClick={stopActive}
              className="btn-secondary h-11 flex-1 border-rose-400/35 text-xs text-rose-200 hover:bg-rose-400/15"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              停止发送
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

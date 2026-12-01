export type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalRxEngine,
  OpticalRxWorkerRequest,
  OpticalRxWorkerResponse,
  OpticalScanEvent,
  OpticalScanTelemetry,
  OpticalTxFrameEvent,
  QuadPoint,
  QuadPosition,
} from "./types";

export {
  OpticalTransmitter,
  paintQrMatrixToCanvas,
  renderStaticQr,
  type OpticalTransmitterStartOptions,
  type OpticalTransmitterUpdateOptions,
  type RenderStaticQrOptions,
} from "./tx-renderer";

export {
  OpticalScanner,
  detectNativeQrDetector,
  type OpticalScannerOptions,
} from "./rx-scanner";

export {
  applyContinuousFocus,
  listVideoDevices,
  openCamera,
  setTorch,
  setZoom,
  stopCamera,
  switchCamera,
  type CameraSession,
  type OpenCameraOptions,
} from "./camera";

export { WakeLockManager } from "./wakelock";

export {
  DEFAULT_IMAGE_MAX_EDGE,
  FAST_IMAGE_TARGET_BYTES,
  MAX_IMAGE_SOURCE_BYTES,
  canUseOffscreenImageCompress,
  compressImageDirect,
  compressImageFast,
  computeScaledDimensions,
  rewriteImageExtension,
  type CompressImageOptions,
  type CompressImageResult,
} from "./image-compress";

export {
  buildOpticalFramesOffThread,
  compressImageOffThread,
  disposePipelineWorker,
  packPayloadOffThread,
  unpackPayloadOffThread,
} from "./pipeline-client";

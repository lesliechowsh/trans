/**
 * Native hardware-accelerated image compression facade.
 *
 * Uses `pipeline.worker.ts` (`createImageBitmap` + `OffscreenCanvas.convertToBlob`)
 * when available, automatically falling back to main-thread `<canvas>.toBlob()`
 * on browsers where `OffscreenCanvas` 2D is unavailable.
 */

export {
  DEFAULT_IMAGE_MAX_EDGE,
  FAST_IMAGE_TARGET_BYTES,
  MAX_IMAGE_SOURCE_BYTES,
  canUseOffscreenImageCompress,
  compressImageDirect,
  computeScaledDimensions,
  rewriteImageExtension,
  type CompressImageOptions,
  type CompressImageResult,
} from "./image-compress-core";

import type { CompressImageOptions, CompressImageResult } from "./image-compress-core";
import { compressImageOffThread } from "./pipeline-client";

/**
 * Compress an image file/blob for ultra-fast optical transfer (default <= 80 KB
 * WebP, with automatic JPEG fallback when WebP encoding is unsupported).
 */
export function compressImageFast(
  file: File | Blob,
  name?: string,
  options?: CompressImageOptions,
): Promise<CompressImageResult> {
  return compressImageOffThread(file, name, options);
}

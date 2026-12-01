export {
  DEFAULT_OPTICAL_DENSITY,
  OPTICAL_DENSITIES,
  OPTICAL_DENSITY_LIST,
  estimateOpticalEtaSec,
  getOpticalPreset,
  recommendOpticalDensity,
  type OpticalDensityPreset,
  type QrEccLevel,
} from "./presets";

export { BASE45_ALPHABET, fromBase45, toBase45 } from "./base45";

export {
  OPTICAL_FOUNTAIN_PREFIX,
  OPTICAL_SINGLE_PREFIX,
  decodeOpticalText,
  encodeOpticalText,
  type DecodedOpticalFrame,
  type OpticalFrameKind,
} from "./framing";

export {
  generateQrMatrix,
  renderQrMatrixToRgba,
  type QrEncodeOptions,
  type QrMatrix,
  type RgbaImageBuffer,
} from "./qr-matrix";

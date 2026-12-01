export {
  ACOUSTIC_PROFILES,
  ALL_ACOUSTIC_PROFILE_IDS,
  DEFAULT_ACOUSTIC_PROFILE,
  DEFAULT_AUDIBLE_CUTOFF_HZ,
  GGWAVE_BIN_HZ,
  GGWAVE_INTERNAL_SAMPLE_RATE,
  GGWAVE_SAMPLES_PER_FRAME,
  HIGHPASS_GUARD_HZ,
  MAX_SAFE_VOLUME,
  MIN_SAFE_VOLUME,
  clampSafeVolume,
  estimateDurationSec,
  getAcousticProfile,
  ggwaveEccBytes,
  profileBandwidthHz,
  type AcousticProfileSpec,
} from "./profiles";

export {
  DEFAULT_FADE_MS,
  DEFAULT_LINEAR_CEILING,
  applyBurstEnvelope,
  applyUltrasonicHighPass,
  conditionUltrasonicTx,
  measureAudibleLeakageDb,
  measureBoundaryDiscontinuity,
  type AudibleLeakageReport,
  type BoundaryDiscontinuityReport,
} from "./conditioning";

export {
  AcousticPartReassembler,
  MAX_FRAME_PARTS,
  PART_FRAME_MAGIC,
  PART_MAX_CHUNK,
  SHORT_FRAME_BYTES,
  SHORT_MAX_PAYLOAD,
  SHORT_SINGLE_MAGIC,
  STD_FOUNTAIN_DIRECT_MAX,
  STD_FOUNTAIN_MAGIC,
  STD_FOUNTAIN_MAX_PAYLOAD,
  STD_FRAME_BYTES,
  STD_SINGLE_DIRECT_MAX,
  STD_SINGLE_MAGIC,
  STD_SINGLE_MAX_PAYLOAD,
  decodeAcousticFrame,
  decodeAcousticPartFrame,
  encodeAcousticFrame,
  encodeFountainAcousticFrame,
  encodeSingleAcousticFrame,
  splitAcousticWireFrames,
  type AcousticFrameInput,
  type DecodedAcousticFrame,
  type DecodedAcousticPart,
} from "./framing";

export { loadGGWave, resetGGWaveLoader } from "./ggwave-loader";

export {
  MAX_SUPPORTED_SAMPLE_RATE,
  MIN_RX_CHUNK_SAMPLES,
  MIN_SUPPORTED_SAMPLE_RATE,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  type UltrasonicEncodeOverrides,
  type UltrasonicReceiverOptions,
  type UltrasonicTransmitterOptions,
} from "./modem";

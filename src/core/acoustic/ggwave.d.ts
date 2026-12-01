declare module "@vpalmisano/ggwave" {
  export interface GGWaveProtocolId {
    readonly value: number;
  }

  export interface GGWaveSampleFormat {
    readonly value: number;
  }

  export type GGWaveProtocolKey =
    | "GGWAVE_PROTOCOL_AUDIBLE_NORMAL"
    | "GGWAVE_PROTOCOL_AUDIBLE_FAST"
    | "GGWAVE_PROTOCOL_AUDIBLE_FASTEST"
    | "GGWAVE_PROTOCOL_ULTRASOUND_NORMAL"
    | "GGWAVE_PROTOCOL_ULTRASOUND_FAST"
    | "GGWAVE_PROTOCOL_ULTRASOUND_FASTEST"
    | "GGWAVE_PROTOCOL_DT_NORMAL"
    | "GGWAVE_PROTOCOL_DT_FAST"
    | "GGWAVE_PROTOCOL_DT_FASTEST"
    | "GGWAVE_PROTOCOL_MT_NORMAL"
    | "GGWAVE_PROTOCOL_MT_FAST"
    | "GGWAVE_PROTOCOL_MT_FASTEST"
    | "GGWAVE_PROTOCOL_CUSTOM_0"
    | "GGWAVE_PROTOCOL_CUSTOM_1"
    | "GGWAVE_PROTOCOL_CUSTOM_2"
    | "GGWAVE_PROTOCOL_CUSTOM_3"
    | "GGWAVE_PROTOCOL_CUSTOM_4"
    | "GGWAVE_PROTOCOL_CUSTOM_5"
    | "GGWAVE_PROTOCOL_CUSTOM_6"
    | "GGWAVE_PROTOCOL_CUSTOM_7"
    | "GGWAVE_PROTOCOL_CUSTOM_8"
    | "GGWAVE_PROTOCOL_CUSTOM_9";

  export type GGWaveProtocolIdMap = Record<GGWaveProtocolKey, GGWaveProtocolId>;

  export interface GGWaveSampleFormatMap {
    readonly GGWAVE_SAMPLE_FORMAT_UNDEFINED: GGWaveSampleFormat;
    readonly GGWAVE_SAMPLE_FORMAT_U8: GGWaveSampleFormat;
    readonly GGWAVE_SAMPLE_FORMAT_I8: GGWaveSampleFormat;
    readonly GGWAVE_SAMPLE_FORMAT_U16: GGWaveSampleFormat;
    readonly GGWAVE_SAMPLE_FORMAT_I16: GGWaveSampleFormat;
    readonly GGWAVE_SAMPLE_FORMAT_F32: GGWaveSampleFormat;
  }

  export interface GGWaveParameters {
    payloadLength: number;
    sampleRateInp: number;
    sampleRateOut: number;
    sampleRate: number;
    samplesPerFrame: number;
    soundMarkerThreshold: number;
    sampleFormatInp: GGWaveSampleFormat;
    sampleFormatOut: GGWaveSampleFormat;
    operatingMode: number;
  }

  export interface GGWaveModule {
    readonly ProtocolId: GGWaveProtocolIdMap;
    readonly SampleFormat: GGWaveSampleFormatMap;
    readonly GGWAVE_OPERATING_MODE_RX: number;
    readonly GGWAVE_OPERATING_MODE_TX: number;
    readonly GGWAVE_OPERATING_MODE_RX_AND_TX: number;
    readonly GGWAVE_OPERATING_MODE_TX_ONLY_TONES: number;
    readonly GGWAVE_OPERATING_MODE_USE_DSS: number;

    getDefaultParameters(): GGWaveParameters;
    init(parameters: GGWaveParameters): number;
    free(instance: number): void;
    encode(
      instance: number,
      data: string | Uint8Array | Int8Array,
      protocolId: GGWaveProtocolId,
      volume: number,
    ): Int8Array | Uint8Array;
    decode(instance: number, waveform: Uint8Array | Int8Array): Int8Array | Uint8Array;
    disableLog(): void;
    enableLog(): void;
    rxToggleProtocol(protocolId: GGWaveProtocolId, state: number): void;
    txToggleProtocol(protocolId: GGWaveProtocolId, state: number): void;
    rxProtocolSetFreqStart(protocolId: GGWaveProtocolId, freqStart: number): void;
    txProtocolSetFreqStart(protocolId: GGWaveProtocolId, freqStart: number): void;
    rxDurationFrames(instance: number): number;
  }

  type GGWaveFactory = () => Promise<GGWaveModule>;

  const ggwaveFactory: GGWaveFactory;
  export default ggwaveFactory;
}

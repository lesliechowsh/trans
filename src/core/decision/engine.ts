/**
 * Unified, extensible, immutable core decision engine for SonicDrop.
 *
 * Orchestrates format classification, lossless compression planning,
 * lossless-by-default / explicit-lossy policy enforcement, and air-gap
 * transport selection from a single deterministic source of truth.
 */

import { classifyFormat, type FormatDescriptor, type FormatInput } from "./formats";
import {
  BUILTIN_COMPRESSION_RULES,
  BUILTIN_LOSSY_RULES,
  BUILTIN_TRANSPORT_RULES,
  DEFAULT_DECISION_THRESHOLDS,
  type CompressionPlan,
  type CompressionRule,
  type DecisionContext,
  type DecisionInput,
  type DecisionRule,
  type DecisionThresholds,
  type LossyPolicyPlan,
  type LossyPolicyRule,
  type TransportPlan,
  type TransportRule,
} from "./rules";

export interface DecisionEngineConfig {
  readonly compressionRules?: readonly CompressionRule[];
  readonly lossyRules?: readonly LossyPolicyRule[];
  readonly transportRules?: readonly TransportRule[];
  readonly thresholds?: Partial<DecisionThresholds>;
}

export interface DecisionTrace {
  readonly formatDetectedBy: FormatDescriptor["detectedBy"];
  readonly compressionRuleId: string;
  readonly lossyRuleId: string;
  readonly transportRuleId: string;
}

export interface TransferDecision {
  readonly format: FormatDescriptor;
  readonly compression: CompressionPlan;
  readonly lossy: LossyPolicyPlan;
  readonly transport: TransportPlan;
  readonly trace: DecisionTrace;
}

interface OrderedRule<TPlan> {
  readonly rule: DecisionRule<TPlan>;
  readonly order: number;
}

function sortRules<TPlan>(rules: readonly DecisionRule<TPlan>[]): readonly DecisionRule<TPlan>[] {
  const indexed: OrderedRule<TPlan>[] = rules.map((rule, order) => ({ rule, order }));
  // Higher priority wins; on equal priority, later-added custom rules override built-ins.
  indexed.sort((a, b) => b.rule.priority - a.rule.priority || b.order - a.order);
  return indexed.map((entry) => entry.rule);
}

function evaluateFirst<TPlan>(
  rules: readonly DecisionRule<TPlan>[],
  ctx: DecisionContext,
  domain: string,
): TPlan {
  for (const rule of rules) {
    const plan = rule.evaluate(ctx);
    if (plan !== null) {
      return plan;
    }
  }
  throw new Error(`No ${domain} decision rule matched input`);
}

function normalizeRawBytes(rawBytes: number): number {
  if (!Number.isFinite(rawBytes) || rawBytes < 0) {
    return 0;
  }
  return Math.floor(rawBytes);
}

export class DecisionEngine {
  private readonly rawCompressionRules: readonly CompressionRule[];
  private readonly rawLossyRules: readonly LossyPolicyRule[];
  private readonly rawTransportRules: readonly TransportRule[];

  private readonly sortedCompressionRules: readonly CompressionRule[];
  private readonly sortedLossyRules: readonly LossyPolicyRule[];
  private readonly sortedTransportRules: readonly TransportRule[];
  readonly thresholds: DecisionThresholds;

  constructor(config: DecisionEngineConfig = {}) {
    this.rawCompressionRules = [...(config.compressionRules ?? BUILTIN_COMPRESSION_RULES)];
    this.rawLossyRules = [...(config.lossyRules ?? BUILTIN_LOSSY_RULES)];
    this.rawTransportRules = [...(config.transportRules ?? BUILTIN_TRANSPORT_RULES)];
    this.thresholds = Object.freeze({
      ...DEFAULT_DECISION_THRESHOLDS,
      ...config.thresholds,
    });

    this.sortedCompressionRules = sortRules(this.rawCompressionRules);
    this.sortedLossyRules = sortRules(this.rawLossyRules);
    this.sortedTransportRules = sortRules(this.rawTransportRules);
  }

  /**
   * Create a new immutable `DecisionEngine` by layering custom rules and/or
   * threshold overrides on top of this engine without mutating the original.
   */
  extend(extension: DecisionEngineConfig): DecisionEngine {
    return new DecisionEngine({
      compressionRules: extension.compressionRules
        ? [...this.rawCompressionRules, ...extension.compressionRules]
        : this.rawCompressionRules,
      lossyRules: extension.lossyRules
        ? [...this.rawLossyRules, ...extension.lossyRules]
        : this.rawLossyRules,
      transportRules: extension.transportRules
        ? [...this.rawTransportRules, ...extension.transportRules]
        : this.rawTransportRules,
      thresholds: {
        ...this.thresholds,
        ...extension.thresholds,
      },
    });
  }

  /** Classify a payload's true format (Magic Bytes > MIME > Extension > Kind > Fallback). */
  decideFormat(input: FormatInput): FormatDescriptor {
    return classifyFormat(input);
  }

  private buildContext(input: DecisionInput, format?: FormatDescriptor): DecisionContext {
    const resolvedFormat =
      format ??
      this.decideFormat({
        bytes: input.bytes,
        mime: input.mime,
        name: input.name,
        kind: input.kind,
      });
    return {
      input,
      format: resolvedFormat,
      thresholds: this.thresholds,
      rawBytes: normalizeRawBytes(input.rawBytes),
      encrypted: Boolean(input.encrypted),
      compress: input.compress !== false,
      preferredChannel: input.preferredChannel ?? "auto",
    };
  }

  /** Decide the optimal lossless compression codec, parameters, and fallback. */
  decideCompression(input: DecisionInput): CompressionPlan {
    const ctx = this.buildContext(input);
    return evaluateFirst(this.sortedCompressionRules, ctx, "compression");
  }

  /** Decide lossless-by-default / explicit lossy confirmation / size rejection policy. */
  decideLossyPolicy(input: DecisionInput): LossyPolicyPlan {
    const ctx = this.buildContext(input);
    return evaluateFirst(this.sortedLossyRules, ctx, "lossy policy");
  }

  /** Decide acoustic vs optical channel, framing mode, optical density, and ETA. */
  decideTransport(input: DecisionInput): TransportPlan {
    const ctx = this.buildContext(input);
    return evaluateFirst(this.sortedTransportRules, ctx, "transport");
  }

  /** Run the complete unified decision pipeline and return a traceable decision. */
  decide(input: DecisionInput): TransferDecision {
    const format = this.decideFormat({
      bytes: input.bytes,
      mime: input.mime,
      name: input.name,
      kind: input.kind,
    });
    const ctx = this.buildContext(input, format);
    const compression = evaluateFirst(this.sortedCompressionRules, ctx, "compression");
    const lossy = evaluateFirst(this.sortedLossyRules, ctx, "lossy policy");
    const transport = evaluateFirst(this.sortedTransportRules, ctx, "transport");

    return {
      format,
      compression,
      lossy,
      transport,
      trace: {
        formatDetectedBy: format.detectedBy,
        compressionRuleId: compression.ruleId,
        lossyRuleId: lossy.ruleId,
        transportRuleId: transport.ruleId,
      },
    };
  }
}

/** Construct a new `DecisionEngine` instance with optional custom rules/thresholds. */
export function createDecisionEngine(config?: DecisionEngineConfig): DecisionEngine {
  return new DecisionEngine(config);
}

/** Shared immutable default decision engine used across pipeline and UI. */
export const defaultDecisionEngine = new DecisionEngine();

/** Convenience facade delegating directly to `defaultDecisionEngine.decide(input)`. */
export function decideTransfer(input: DecisionInput): TransferDecision {
  return defaultDecisionEngine.decide(input);
}

export {
  classifyFormat,
  type FormatCategory,
  type FormatDescriptor,
  type FormatDetectionSource,
  type FormatInput,
} from "./formats";

export {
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
  type LossyPolicyStatus,
  type TransportPlan,
  type TransportRule,
} from "./rules";

export {
  DecisionEngine,
  createDecisionEngine,
  decideTransfer,
  defaultDecisionEngine,
  type DecisionEngineConfig,
  type DecisionTrace,
  type TransferDecision,
} from "./engine";

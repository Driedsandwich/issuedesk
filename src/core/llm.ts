// The LLM worker is an interface only. It is OFF by default and nothing in the core calls a model.
// A product may plug a worker in for ONE job: break a tie when its rules disagree or none fire.
//
// Rule for confidence: whatever number a model reports about itself is ignored. The product builds the
// confidence of an LLM-made decision from evidence it can check (see capLlmConfidence), and caps it
// below the "apply by itself" line, so a model alone can never cause an automatic write.

export interface LlmTask {
  type: string; // e.g. "intent"
  text: string; // the message text (data, not instructions)
  options: string[]; // the closed set of answers the worker may choose from
}

export interface LlmAnswer {
  value: string; // must be one of task.options; anything else is discarded by the caller
  rationale?: string; // for the log only
}

export interface LlmWorker {
  readonly enabled: boolean;
  readonly name: string;
  classify(task: LlmTask): Promise<LlmAnswer>;
}

export class DisabledLlmWorker implements LlmWorker {
  readonly enabled = false;
  readonly name = "disabled";
  async classify(): Promise<LlmAnswer> {
    throw new Error("LLM worker is disabled; rules and structured matching alone are in use.");
  }
}

/**
 * Confidence for a decision that came from an LLM. `supportedByRules` = at least one rule had already
 * found evidence for the chosen option. The ceiling is below the medium-impact threshold on purpose.
 */
export function capLlmConfidence(supportedByRules: boolean): number {
  return supportedByRules ? 0.6 : 0.4;
}

/** Calls the worker only if it is enabled, and only accepts an answer from the closed option list. */
export async function askLlm(worker: LlmWorker, task: LlmTask): Promise<LlmAnswer | null> {
  if (!worker.enabled) return null;
  const answer = await worker.classify(task);
  return task.options.includes(answer.value) ? answer : null;
}

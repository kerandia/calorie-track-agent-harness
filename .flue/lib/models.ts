/**
 * Chat model. DeepSeek V4 Pro follows long instructions and tool use more
 * reliably than the flash model — that is what a turn spends its time on
 * (logging, pages, search, the notebook, reminders). Photos stay on
 * VISION_MODEL_ID: DeepSeek here is not the multimodal model, and the flash
 * model is already tuned for kind + inventory.
 *
 * Both ids are registered in app.ts. The OpenRouter id is the same model on
 * another provider, used while Nebius is degraded (lib/modelHealth.ts).
 */
export const MAIN_MODEL_ID = "deepseek-ai/DeepSeek-V4-Pro-0813";
export const MAIN_MODEL = `nebius/${MAIN_MODEL_ID}`;
/** Nebius serves this model with a 160k window. Compaction math must use it. */
export const MAIN_MODEL_CONTEXT_WINDOW = 163_840;

export const FALLBACK_MODEL_ID = "deepseek/deepseek-v4-pro";
export const FALLBACK_MODEL = `openrouter/${FALLBACK_MODEL_ID}`;
export const FALLBACK_MODEL_CONTEXT_WINDOW = 1_048_576;

/** GLM-5.3-Flash. Vision only — see vision.ts. */
export const VISION_MODEL_ID = "zai-org/GLM-5.3-Flash";
export const VISION_MODEL_CONTEXT_WINDOW = 1_048_576;

/**
 * How much transcript a turn actually carries before Flue compacts older
 * turns into a summary. Either model's window could take more, but every
 * turn re-sends the whole transcript. Facts live in Redis anyway.
 */
export const WORKING_CONTEXT_TOKENS = 60_000;

export const DEFAULT_VISION_FALLBACK_MODEL = "google/gemma-4-26b-a4b-it:free";

/** Window of the model a turn actually selected, so compaction stays at WORKING_CONTEXT_TOKENS. */
export function contextWindowFor(model: string): number {
  return model === FALLBACK_MODEL ? FALLBACK_MODEL_CONTEXT_WINDOW : MAIN_MODEL_CONTEXT_WINDOW;
}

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

/**
 * Nebius refuses DeepSeek requests over 679,162 input tokens whatever the
 * window. A transcript estimated past this can't even be summarised there,
 * so that one turn (compaction included) runs on LARGE_BACKLOG_MODEL.
 */
export const MAIN_MODEL_MAX_INPUT_TOKENS = 600_000;

/**
 * GLM-5.3-Flash on Nebius: a 1M window, and it served 600k+-token turns in
 * production without an error (it was the chat model until December). The
 * OpenRouter fallback would fit too, but a request that size reserves more
 * prepaid credit than that account keeps.
 */
export const LARGE_BACKLOG_MODEL = `nebius/${VISION_MODEL_ID}`;

export const DEFAULT_VISION_FALLBACK_MODEL = "google/gemma-4-26b-a4b-it:free";

/** Window of the model a turn actually selected, so compaction stays at WORKING_CONTEXT_TOKENS. */
export function contextWindowFor(model: string): number {
  if (model === FALLBACK_MODEL) return FALLBACK_MODEL_CONTEXT_WINDOW;
  if (model === LARGE_BACKLOG_MODEL) return VISION_MODEL_CONTEXT_WINDOW;
  return MAIN_MODEL_CONTEXT_WINDOW;
}

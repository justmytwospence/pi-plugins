import type {
  ClassifierAnswer,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierQuestion,
  ClassifierResult,
  Usage,
} from "@earendil-works/pi-ai";

export const GEMINI_PROVIDER = "system1-gemini";
export const GEMINI_MODEL = "gemini-decision-2";
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_API = "gemini-decisions";
const LABEL = "Gemini Decisions";

export const geminiModel = {
  type: "classifier",
  id: GEMINI_MODEL,
  name: "Gemini Decision 2",
  api: GEMINI_API,
  provider: GEMINI_PROVIDER,
  baseUrl: GEMINI_BASE_URL,
  input: ["text", "image"],
  cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 262144,
} as unknown as ClassifierModel<never>;

export function nativeGeminiTarget(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  const entry = model as Record<string, unknown>;
  return (
    entry.type === "classifier" &&
    entry.provider === GEMINI_PROVIDER &&
    entry.id === GEMINI_MODEL &&
    entry.api === GEMINI_API &&
    (entry.baseUrl === GEMINI_BASE_URL || entry.baseUrl === `${GEMINI_BASE_URL}/`)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function num(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${LABEL} returned an invalid ${what}`);
  return value;
}

function wireQuestion(question: ClassifierQuestion): Record<string, unknown> {
  if (question.type === "bool") {
    const { true: yes, false: no } = question.criteria;
    return {
      type: "noul",
      instructions: question.instructions,
      ...(yes || no ? { criteria: { true_description: yes, false_description: no } } : {}),
    };
  }
  return { type: question.type, instructions: question.instructions, criteria: question.criteria };
}

function wireInput(context: ClassifierContext): unknown {
  const state = JSON.stringify(context.state);
  const images = context.images ?? [];
  if (!images.length) return state;
  return [
    { type: "text", text: state },
    ...images.map((image) => ({ type: "image", data: image.data, mime_type: image.mimeType })),
  ];
}

function parseAnswer(id: string, question: ClassifierQuestion, answer: unknown): ClassifierAnswer {
  if (!isRecord(answer)) throw new Error(`${LABEL} did not return an answer for ${id}`);
  if (question.type === "bool") {
    if (answer.type !== "noul") throw new Error(`${LABEL} did not return a yes/no answer for ${id}`);
    return { type: "bool", probability: num(answer.noul, `probability for ${id}`) };
  }
  if (question.type === "score") {
    if (answer.type !== "score") throw new Error(`${LABEL} did not return a score answer for ${id}`);
    return { type: "score", score: num(answer.score, `score for ${id}`), confidence: num(answer.confidence, `confidence for ${id}`) };
  }
  if (answer.type !== "choice" || typeof answer.choice !== "string" || !Object.hasOwn(question.criteria, answer.choice))
    throw new Error(`${LABEL} did not return a choice answer for ${id}`);
  const labels = Object.keys(question.criteria);
  const raw = answer.probabilities;
  if (!isRecord(raw) || Object.keys(raw).length !== labels.length || !labels.every((label) => Object.hasOwn(raw, label)))
    throw new Error(`${LABEL} returned invalid probabilities for ${id}`);
  const values = labels.map((label) => {
    const p = raw[label];
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1)
      throw new Error(`${LABEL} returned invalid probabilities for ${id}`);
    return p;
  });
  const sum = values.reduce((a, b) => a + b, 0);
  // The API rounds probabilities; tolerate that, but not a distribution that is wrong.
  if (Math.abs(sum - 1) > 0.02) throw new Error(`${LABEL} returned invalid probabilities for ${id}`);
  return {
    type: "choice",
    choice: answer.choice,
    probabilities: Object.fromEntries(labels.map((label, i) => [label, values[i]! / sum])),
    confidence: num(answer.confidence, `confidence for ${id}`),
  };
}

async function parseUsage(value: unknown, model: ClassifierModel<never>): Promise<Usage | undefined> {
  if (!isRecord(value) || typeof value.total_input_tokens !== "number" || !Number.isFinite(value.total_input_tokens))
    return undefined;
  const input = value.total_input_tokens;
  const usage: Usage = {
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: typeof value.total_tokens === "number" && Number.isFinite(value.total_tokens) ? value.total_tokens : input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  try {
    const { calculateCost } = await import("@earendil-works/pi-ai");
    if (typeof calculateCost === "function") usage.cost = calculateCost(model as never, usage);
  } catch {
    /* Cost stays unknown-as-zero rather than failing a billed judgment. */
  }
  return usage;
}

function errorText(status: number, statusText: string, body: string): string {
  let message = statusText;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === "string" && parsed.error.message) message = parsed.error.message;
  } catch {
    /* Non-JSON error body: keep the status text. */
  }
  return `${LABEL} error (${status}): ${message}`.slice(0, 300);
}

/** Classification through Google's Decisions API, one request per call and never retried here. */
export const classifyGemini = async (
  model: ClassifierModel<never>,
  context: ClassifierContext,
  options?: ClassifierOptions,
): Promise<ClassifierResult> => {
  const output: ClassifierResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  try {
    const apiKey = options?.apiKey;
    if (!apiKey) throw new Error(`${LABEL} has no API key configured`);
    let body: unknown = {
      model: model.id,
      input: wireInput(context),
      questions: Object.fromEntries(Object.entries(context.questions).map(([id, q]) => [id, wireQuestion(q)])),
    };
    const replaced = await options?.onPayload?.(body, model);
    if (replaced !== undefined) body = replaced;
    const response = await (options?.fetch ?? globalThis.fetch)(`${model.baseUrl.replace(/\/+$/u, "")}/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: options?.signal,
    });
    await options?.onResponse?.(
      { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
      model,
    );
    const text = await response.text();
    if (!response.ok) throw new Error(errorText(response.status, response.statusText, text));
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${LABEL} returned an unexpected response`);
    }
    if (!isRecord(parsed)) throw new Error(`${LABEL} returned an unexpected response`);
    // Set before parsing answers: a request with malformed answers was still billed.
    const usage = await parseUsage(parsed.usage, model);
    if (usage) output.usage = usage;
    if (!isRecord(parsed.answers)) throw new Error(`${LABEL} returned an unexpected response`);
    const answers = parsed.answers;
    output.answers = Object.fromEntries(
      Object.entries(context.questions).map(([id, question]) => [
        id,
        parseAnswer(id, question, Object.hasOwn(answers, id) ? answers[id] : undefined),
      ]),
    );
    return output;
  } catch (error) {
    output.answers = {};
    output.stopReason = options?.signal?.aborted ? "aborted" : "error";
    output.errorMessage = error instanceof Error ? error.message : `${LABEL} request failed`;
    return output;
  }
};

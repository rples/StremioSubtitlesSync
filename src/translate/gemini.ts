import { log } from "../log";

/** Overridable so the end-to-end test can point at a stub server. */
const API = (
  process.env.GEMINI_API_BASE ?? "https://generativelanguage.googleapis.com/v1beta"
).replace(/\/+$/, "");

const TIMEOUT_MS = 90_000;

/**
 * How long to wait before each retry of a request that Gemini was too busy for.
 * When Gemini itself asks for a longer pause, that one is used.
 */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/** The translation cannot be done at all: a bad key, a spent quota, no network. */
export class TranslationError extends Error {
  constructor(
    message: string,
    /** HTTP status for the player. 503 means that trying again later can work. */
    readonly status = 502,
  ) {
    super(message);
    this.name = "TranslationError";
  }
}

/**
 * Gemini answered, but not with something usable: it blocked the text, or left
 * lines out. A smaller piece of the same text often works.
 */
export class UnusableAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusableAnswerError";
  }
}

export interface GeminiOptions {
  apiKey: string;
  model: string;
}

export interface NumberedLine {
  id: number;
  text: string;
}

const ANSWER_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "integer" },
      text: { type: "string" },
    },
    required: ["id", "text"],
  },
};

/**
 * Films contain swearing, threats and violence. With the default filters a
 * harmless crime film would lose lines.
 */
const SAFETY_SETTINGS = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
].map((category) => ({ category, threshold: "OFF" }));

/** Sends one prompt and returns the numbered lines from the answer. */
export async function askForLines(
  instructions: string,
  prompt: string,
  options: GeminiOptions,
): Promise<NumberedLine[]> {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: instructions }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    safetySettings: SAFETY_SETTINGS,
    generationConfig: {
      // A little thinking is enough here. The usual level is much slower.
      thinkingConfig: { thinkingLevel: "LOW" },
      responseFormat: {
        text: { mimeType: "APPLICATION_JSON", schema: ANSWER_SCHEMA },
      },
    },
  });

  const response = await postWithRetries(body, options);
  const answer: unknown = await response.json().catch(() => null);
  return parseLines(answerText(answer));
}

async function postWithRetries(body: string, options: GeminiOptions): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const { response, problem, canRetry, retryAfterMs } = await post(body, options);
    if (response) return response;

    if (!canRetry) throw new TranslationError(problem);

    const ownDelay = RETRY_DELAYS_MS[attempt];
    if (ownDelay === undefined) throw new TranslationError(problem, 503);

    const wait = Math.max(ownDelay, retryAfterMs ?? 0);
    log.warn(`${problem} Retrying in ${Math.ceil(wait / 1000)}s`);
    await sleep(wait);
  }
}

interface PostResult {
  /** Set only when the request succeeded. */
  response?: Response;
  problem: string;
  canRetry: boolean;
  /** The pause Gemini asked for. */
  retryAfterMs?: number | undefined;
}

async function post(body: string, options: GeminiOptions): Promise<PostResult> {
  const url = `${API}/models/${encodeURIComponent(options.model)}:generateContent`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": options.apiKey,
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { problem: `Gemini could not be reached: ${message}.`, canRetry: true };
  }

  if (response.ok) return { response, problem: "", canRetry: false };

  const refusal = await readRefusal(response);
  return {
    problem: `Gemini returned ${response.status}: ${refusal.message}`,
    // Waiting a minute does not help against a limit that resets once a day.
    canRetry: (response.status === 429 && !refusal.dailyLimit) || response.status >= 500,
    retryAfterMs: refusal.retryAfterMs,
  };
}

interface Refusal {
  message: string;
  dailyLimit: boolean;
  retryAfterMs?: number | undefined;
}

/** The parts of a Gemini error that are read here. */
interface ErrorAnswer {
  error?: {
    message?: string;
    details?: {
      /** Such as "56s". */
      retryDelay?: string;
      violations?: { description?: string; quotaId?: string; quotaValue?: string }[];
    }[];
  };
}

async function readRefusal(response: Response): Promise<Refusal> {
  const text = await response.text().catch(() => "");
  let error: ErrorAnswer["error"];
  try {
    error = (JSON.parse(text) as ErrorAnswer).error;
  } catch {
    // Not JSON, for example a proxy's error page. The raw text has to do.
  }

  const details = error?.details ?? [];
  const violations = details.flatMap((detail) => detail.violations ?? []);
  const retrySeconds = parseFloat(details.find((d) => d.retryDelay)?.retryDelay ?? "");

  // The general message about a spent quota is long and does not say which one.
  const quota = violations.find((violation) => violation.quotaId);
  const message = quota
    ? `${quota.description ?? quota.quotaId} (limit ${quota.quotaValue ?? "unknown"})`
    : (error?.message ?? text);

  return {
    message: message.slice(0, 300),
    dailyLimit: violations.some((violation) => violation.quotaId?.includes("PerDay")),
    retryAfterMs: Number.isFinite(retrySeconds) ? retrySeconds * 1000 : undefined,
  };
}

/** The parts of a Gemini answer that are read here. */
interface GenerateContentAnswer {
  candidates?: {
    finishReason?: string;
    content?: { parts?: { text?: string; thought?: boolean }[] };
  }[];
  promptFeedback?: { blockReason?: string };
}

function answerText(value: unknown): string {
  const answer = (value ?? {}) as GenerateContentAnswer;

  const blocked = answer.promptFeedback?.blockReason;
  if (blocked) throw new UnusableAnswerError(`the text was blocked (${blocked})`);

  const candidate = answer.candidates?.[0];
  if (candidate?.finishReason !== "STOP") {
    throw new UnusableAnswerError(`the answer ended early (${candidate?.finishReason ?? "empty"})`);
  }

  return (candidate.content?.parts ?? [])
    .filter((part) => !part.thought)
    .map((part) => part.text ?? "")
    .join("");
}

function parseLines(json: string): NumberedLine[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new UnusableAnswerError("the answer is not valid JSON");
  }
  if (!Array.isArray(parsed)) throw new UnusableAnswerError("the answer is not a list");

  return parsed.filter(
    (line): line is NumberedLine =>
      typeof line?.id === "number" && typeof line?.text === "string",
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

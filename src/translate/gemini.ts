import {
  numberedLines,
  parseJson,
  requestJson,
  UnusableAnswerError,
  type NumberedLine,
  type Refusal,
  type Translator,
} from "./request";

/** Overridable so the end-to-end test can point at a stub server. */
const API = (
  process.env.GEMINI_API_BASE ?? "https://generativelanguage.googleapis.com/v1beta"
).replace(/\/+$/, "");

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

/** Sends one prompt to Gemini and returns the numbered lines from the answer. */
export async function askGemini(
  instructions: string,
  prompt: string,
  translator: Translator,
): Promise<NumberedLine[]> {
  const answer = await requestJson({
    service: "Gemini",
    url: `${API}/models/${encodeURIComponent(translator.model)}:generateContent`,
    headers: { "x-goog-api-key": translator.apiKey },
    body: {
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
    },
    readRefusal,
  });
  return numberedLines(parseJson(answerText(answer)));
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

  // Waiting a minute does not help against a limit that resets once a day.
  const dailyLimit = violations.some((violation) => violation.quotaId?.includes("PerDay"));
  return {
    message,
    canRetry: (response.status === 429 && !dailyLimit) || response.status >= 500,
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

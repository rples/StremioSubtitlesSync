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
const API = (process.env.OPENAI_API_BASE ?? "https://api.openai.com/v1").replace(/\/+$/, "");

/** In strict mode the root must be an object, and every object must be closed. */
const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          text: { type: "string" },
        },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["lines"],
  additionalProperties: false,
};

/** Billing problems come as 429 too, but waiting does not solve them. */
const BILLING_CODES = [
  "insufficient_quota",
  "credit_balance_exhausted",
  "billing_not_active",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
];

/** Sends one prompt to OpenAI and returns the numbered lines from the answer. */
export async function askOpenAi(
  instructions: string,
  prompt: string,
  translator: Translator,
): Promise<NumberedLine[]> {
  const answer = await askOpenAiForJson(translator, {
    instructions,
    input: prompt,
    schema: ANSWER_SCHEMA,
  });
  return numberedLines((answer as { lines?: unknown } | null)?.lines);
}

interface Question {
  instructions: string;
  input: string;
  /** The shape of the answer, as a JSON schema. */
  schema: unknown;
  /** Lets the model search the web, at most this many times. */
  maxSearches?: number;
}

export async function askOpenAiForJson(
  translator: Translator,
  question: Question,
): Promise<unknown> {
  const webSearch = {
    tools: [{ type: "web_search", search_context_size: "low" }],
    max_tool_calls: question.maxSearches,
  };

  const answer = await requestJson({
    service: "OpenAI",
    url: `${API}/responses`,
    headers: { Authorization: `Bearer ${translator.apiKey}` },
    body: {
      model: translator.model,
      instructions: question.instructions,
      input: question.input,
      ...(question.maxSearches ? webSearch : {}),
      // Otherwise OpenAI keeps the text for 30 days.
      store: false,
      // More thinking was slower and dearer in tests, and got no more genders right.
      reasoning: { effort: "low" },
      text: {
        format: { type: "json_schema", name: "answer", strict: true, schema: question.schema },
      },
    },
    readRefusal,
  });

  return parseJson(answerText(answer));
}

async function readRefusal(response: Response): Promise<Refusal> {
  const text = await response.text().catch(() => "");
  let error: { code?: string; message?: string } | undefined;
  try {
    error = (JSON.parse(text) as { error?: typeof error }).error;
  } catch {
    // Not JSON, for example a proxy's error page. The raw text has to do.
  }

  const needsPayment = BILLING_CODES.includes(error?.code ?? "");
  const mayHelp = response.headers.get("x-should-retry") !== "false";
  const wasBusy = response.status === 429 || response.status >= 500;

  // With a wrong key, the message repeats a part of it.
  const message = (error?.message ?? text).replace(/sk-\S+/g, "sk-...");
  return {
    message: error?.code ? `${message} (${error.code})` : message,
    canRetry: wasBusy && mayHelp && !needsPayment,
    retryAfterMs: retryAfterMs(response.headers),
  };
}

function retryAfterMs(headers: Headers): number | undefined {
  const ms = parseFloat(headers.get("retry-after-ms") ?? "");
  if (Number.isFinite(ms)) return ms;
  const seconds = parseFloat(headers.get("retry-after") ?? "");
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/** The parts of an OpenAI answer that are read here. */
interface ResponsesAnswer {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: {
    type?: string;
    content?: { type?: string; text?: string }[];
  }[];
}

function answerText(value: unknown): string {
  const answer = (value ?? {}) as ResponsesAnswer;
  if (answer.status !== "completed") {
    const reason = answer.incomplete_details?.reason ?? answer.status ?? "empty";
    throw new UnusableAnswerError(`the answer ended early (${reason})`);
  }

  const parts = (answer.output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? []);
  if (parts.some((part) => part.type === "refusal")) {
    throw new UnusableAnswerError("the model refused the text");
  }
  return parts
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("");
}

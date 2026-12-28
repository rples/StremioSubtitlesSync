import { log } from "../log";

/** What the translation services have in common: sending, retrying, errors. */

const TIMEOUT_MS = 90_000;

/**
 * How long to wait before each retry of a request that the service was too busy
 * for. When the service itself asks for a longer pause, that one is used.
 */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/** Which service translates, and how. */
export interface Translator {
  service: "gemini" | "openai";
  apiKey: string;
  model: string;
  /** How many requests to send at the same time. */
  parallel: number;
}

export interface NumberedLine {
  id: number;
  text: string;
}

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
 * The service answered, but not with something usable: it blocked the text, or
 * left lines out. A smaller piece of the same text often works.
 */
export class UnusableAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusableAnswerError";
  }
}

/** Why the service did not answer the request. */
export interface Refusal {
  message: string;
  canRetry: boolean;
  /** The pause the service asked for. */
  retryAfterMs?: number | undefined;
}

export interface ServiceRequest {
  /** The name for messages, such as "Gemini". */
  service: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  readRefusal: (response: Response) => Promise<Refusal>;
}

/** Sends the request, again if the service was busy, and returns its JSON answer. */
export async function requestJson(request: ServiceRequest): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const result = await send(request);
    if (result instanceof Response) return result.json().catch(() => null);

    if (!result.canRetry) throw new TranslationError(result.message);

    const ownDelay = RETRY_DELAYS_MS[attempt];
    if (ownDelay === undefined) throw new TranslationError(result.message, 503);

    const wait = Math.max(ownDelay, result.retryAfterMs ?? 0);
    log.warn(`${result.message} Retrying in ${Math.ceil(wait / 1000)}s`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function send(request: ServiceRequest): Promise<Response | Refusal> {
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...request.headers },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { message: `${request.service} could not be reached: ${message}.`, canRetry: true };
  }
  if (response.ok) return response;

  const refusal = await request.readRefusal(response);
  return {
    ...refusal,
    message: `${request.service} returned ${response.status}: ${refusal.message.slice(0, 300)}`,
  };
}

/** Reads the answer as JSON. Both services are asked for JSON only. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UnusableAnswerError("the answer is not valid JSON");
  }
}

export function numberedLines(value: unknown): NumberedLine[] {
  if (!Array.isArray(value)) throw new UnusableAnswerError("the answer is not a list");
  return value.filter(
    (line): line is NumberedLine =>
      typeof line?.id === "number" && typeof line?.text === "string",
  );
}

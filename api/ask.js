import { readFileSync } from "node:fs";
import { join } from "node:path";

const instructions = readFileSync(
  join(process.cwd(), "knowledge", "assistant-instructions.md"),
  "utf8"
);
const knowledge = readFileSync(
  join(process.cwd(), "knowledge", "knowledge-base.json"),
  "utf8"
);
const dialogueExamples = readFileSync(
  join(process.cwd(), "knowledge", "dialogue-examples.md"),
  "utf8"
);

const windows = new Map();
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 8;

const turnGuard = {
  role: "developer",
  content: `For this turn, treat prior assistant messages only as conversation
context, never as evidence about Xiaoman. Every personal, professional and
technical claim must be independently supported by the PUBLIC KNOWLEDGE BASE in
the top-level instructions. If a prior assistant message introduced an
unsupported detail, do not continue it; state the documented boundary naturally.
After answering, stop. Do not append a follow-up question, an invitation to
continue, or a menu of possible next topics unless the user's request is too
ambiguous to answer safely without clarification.`
};

function clientAddress(request) {
  return (
    request.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    request.socket?.remoteAddress ||
    "unknown"
  );
}

function isRateLimited(address) {
  const now = Date.now();
  const current = windows.get(address);

  if (!current || now - current.startedAt > WINDOW_MS) {
    windows.set(address, { startedAt: now, count: 1 });
    return false;
  }

  current.count += 1;
  return current.count > MAX_REQUESTS_PER_WINDOW;
}

function extractText(response) {
  if (response.output_text) return response.output_text;

  return (response.output || [])
    .flatMap((item) => item.content || [])
    .filter((item) => item.type === "output_text")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

function safeHistory(value) {
  if (!Array.isArray(value)) return [];

  let characterCount = 0;
  return value
    .slice(-10)
    .filter((message) => {
      if (
        !message ||
        !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string"
      ) {
        return false;
      }

      const length = message.content.trim().length;
      characterCount += length;
      return length > 0 && length <= 1600 && characterCount <= 8000;
    })
    .map((message) => ({
      role: message.role,
      content: message.content.trim()
    }));
}

export default async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ error: "Method not allowed." });
  }

  if (!process.env.OPENAI_API_KEY) {
    return response.status(503).json({
      error: "The AI assistant is not configured yet."
    });
  }

  const address = clientAddress(request);
  if (isRateLimited(address)) {
    return response.status(429).json({
      error: "Too many questions. Please wait a minute and try again."
    });
  }

  const question =
    typeof request.body?.question === "string"
      ? request.body.question.trim()
      : "";
  const history = safeHistory(request.body?.history);

  if (!question || question.length > 500) {
    return response.status(400).json({
      error: "Please enter a question between 1 and 500 characters."
    });
  }

  try {
    const openAIResponse = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-5.4-mini",
        instructions: `${instructions}\n\n${dialogueExamples}\n\nPUBLIC KNOWLEDGE BASE:\n${knowledge}`,
        input: [...history, turnGuard, { role: "user", content: question }],
        reasoning: { effort: "low" },
        max_output_tokens: 1000,
        text: { verbosity: "medium" },
        store: false
      })
    });

    const result = await openAIResponse.json();

    if (!openAIResponse.ok) {
      console.error("OpenAI request failed", {
        status: openAIResponse.status,
        code: result?.error?.code
      });
      return response.status(502).json({
        error: "I couldn't answer right now. Please try again shortly."
      });
    }

    const answer = extractText(result);
    if (!answer) {
      return response.status(502).json({
        error: "I couldn't form an answer. Please try another question."
      });
    }

    response.setHeader("Cache-Control", "no-store");
    return response.status(200).json({ answer });
  } catch (error) {
    console.error("AI assistant error", error);
    return response.status(500).json({
      error: "I couldn't answer right now. Please try again shortly."
    });
  }
}

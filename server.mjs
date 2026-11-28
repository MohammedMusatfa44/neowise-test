import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as mockClassify } from "./mock-ai.mjs";

export const TOPICS = ["delivery", "pricing", "other"];
export const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;

const html = await readFile(new URL("./index.html", import.meta.url));

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

class InvalidInput extends Error {}

// Читает тело запроса и возвращает непустой text. Любая проблема -> InvalidInput.
async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new InvalidInput("body too large");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("bad json");
  }
  if (!body || typeof body.text !== "string" || body.text.trim() === "") {
    throw new InvalidInput("text must be a non-empty string");
  }
  return body.text;
}

// Вызов модели с жёстким лимитом ожидания (AbortController + Promise.race).
async function callModel(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Проверка ответа модели: валидный JSON-объект, известная тема, непустой черновик.
export function validateModelOutput(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: "bad_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "bad_shape" };
  if (!TOPICS.includes(parsed.topic)) return { error: "unknown_topic" };
  if (typeof parsed.draft !== "string" || parsed.draft.trim() === "") return { error: "empty_draft" };
  return { topic: parsed.topic, draft: parsed.draft };
}

export function createApp({ classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS, log = console.warn } = {}) {
  async function handleTriage(request, response) {
    let text;
    try {
      text = await readText(request);
    } catch (error) {
      if (error instanceof InvalidInput) return json(response, 400, { status: "invalid_input" });
      throw error;
    }

    let raw;
    try {
      raw = await callModel(classify, text, timeoutMs);
    } catch (error) {
      log(`[triage] manual_review: ${error.message === "timeout" ? "timeout" : "model_error"}`);
      return json(response, 200, MANUAL_REVIEW);
    }

    const checked = validateModelOutput(raw);
    if (checked.error) {
      log(`[triage] manual_review: ${checked.error}`);
      return json(response, 200, MANUAL_REVIEW);
    }
    return json(response, 200, { status: "ready", topic: checked.topic, draft: checked.draft });
  }

  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch (error) {
      log(`[triage] server_error: ${error.message}`);
      if (!response.headersSent) json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
}

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./server.mjs";

let server;
let base;

before(async () => {
  server = createApp({ log: () => {} }); // реальный имитатор, лимит 300 мс, без шума в логах
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

const post = (body, raw = false) =>
  fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

const MANUAL = { status: "manual_review", topic: null, draft: null };

test("успех: тема и непустой черновик", async () => {
  const r = await post({ text: "Какая стоимость доставки?" });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "ready");
  assert.equal(r.body.topic, "pricing");
  assert.ok(r.body.draft.trim().length > 0);
});

test("тема delivery и other определяются", async () => {
  assert.equal((await post({ text: "Где моя доставка?" })).body.topic, "delivery");
  assert.equal((await post({ text: "Здравствуйте" })).body.topic, "other");
});

for (const [name, payload, raw] of [
  ["пустая строка", { text: "" }],
  ["только пробелы", { text: "  \n\t " }],
  ["нет поля text", {}],
  ["text не строка", { text: 42 }],
  ["text null", { text: null }],
  ["битый JSON", "{not json", true],
  ["пустое тело", "", true],
]) {
  test(`invalid_input: ${name}`, async () => {
    const r = await post(payload, raw);
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { status: "invalid_input" });
  });
}

test("таймаут модели -> manual_review быстрее 1 с", async () => {
  const started = Date.now();
  const r = await post({ text: "Помогите [timeout]" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, MANUAL);
  assert.ok(Date.now() - started < 1_000, "ожидание ограничено ~300 мс");
});

for (const tag of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`сбой модели ${tag} -> manual_review без темы и черновика`, async () => {
    const r = await post({ text: `Заявка ${tag}` });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, MANUAL);
  });
}

test("ответ модели с нестроковым черновиком или не объектом -> manual_review", async () => {
  for (const raw of ['{"topic":"other","draft":123}', "null", "[]", '{"topic":"other"}']) {
    const app = createApp({ classify: async () => raw, log: () => {} });
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/triage`, {
      method: "POST",
      body: JSON.stringify({ text: "x" }),
    });
    assert.deepEqual(await res.json(), MANUAL, raw);
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  }
});

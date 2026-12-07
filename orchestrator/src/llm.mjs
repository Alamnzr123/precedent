// orchestrator/src/llm.mjs — LLM calls over plain REST (no SDK). Two providers:
//   Gemini (default): GEMINI_API_KEY (+ optional GEMINI_MODEL)
//   Any OpenAI-compatible API (Groq, OpenRouter, Cerebras, OpenAI...): LLM_BASE_URL + LLM_API_KEY (+ optional LLM_MODEL)
//   If LLM_BASE_URL is set, it is used instead of Gemini.
// Model: GEMINI_MODEL if set, otherwise the newest generally available "flash" model your key can use
// (Google renames models often, so we ask the API instead of hard-coding one). Run `npm run llm:check` to see it.
// Free tier note: Google may use free-tier prompts to improve its products. Only send synthetic/demo data.
const BASE = "https://generativelanguage.googleapis.com/v1beta";
let cachedModel;

const key = () => {
  const k = process.env.GEMINI_API_KEY;
  if (!k) throw new Error("GEMINI_API_KEY is empty. Create a key at https://aistudio.google.com/apikey and put it in .env");
  return k;
};

export async function listModels() {
  if (oaBase()) return oaListModels();
  const res = await fetch(`${BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key() } });
  if (!res.ok) throw new Error(`Gemini list models: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const { models = [] } = await res.json();
  return models
    .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""));
}

const version = (id) => Number((id.match(/gemini-(\d+(?:\.\d+)?)/) ?? [])[1] ?? 0);

export async function resolveModel() {
  if (cachedModel) return cachedModel;
  if (oaBase()) {
    if (process.env.LLM_MODEL) return (cachedModel = process.env.LLM_MODEL);
    throw new Error(`Set LLM_MODEL in .env. Models for this key: ${(await oaListModels()).slice(0, 25).join(", ")}`);
  }
  if (process.env.GEMINI_MODEL) return (cachedModel = process.env.GEMINI_MODEL);
  const ids = await listModels();
  const flash = ids.filter((id) => /flash/.test(id) && !/lite|image|tts|live|audio|embedding|thinking-exp|exp-\d|preview/.test(id));
  const pick = ids.includes("gemini-flash-latest") ? "gemini-flash-latest"
    : flash.sort((a, b) => version(b) - version(a) || a.length - b.length)[0]
    ?? ids.find((id) => /flash/.test(id));
  if (!pick) throw new Error(`No flash model available for this key. Set GEMINI_MODEL in .env. Available: ${ids.slice(0, 15).join(", ")}`);
  return (cachedModel = pick);
}

// ---- OpenAI-compatible provider ----------------------------------------------------------------------
const oaBase = () => process.env.LLM_BASE_URL?.replace(/\/$/, "");
const oaHeaders = () => ({ Authorization: `Bearer ${process.env.LLM_API_KEY ?? ""}`, "Content-Type": "application/json" });
export const provider = () => (oaBase() ? `openai-compatible (${new URL(oaBase()).host})` : "gemini");

async function oaListModels() {
  const res = await fetch(`${oaBase()}/models`, { headers: oaHeaders() });
  if (!res.ok) throw new Error(`${provider()} list models: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const { data = [] } = await res.json();
  return data.map((m) => m.id);
}

async function oaGenerate({ system, prompt, json, temperature, maxOutputTokens }) {
  const model = await resolveModel();
  // JSON mode in OpenAI-style APIs returns an OBJECT, so arrays come back as {"items": [...]}; callers unwrap .items.
  const sys = [system, json ? 'Always answer with one JSON object and nothing else. If the task asks for an array, return {"items": <that array>}.' : ""].filter(Boolean).join("\n\n");
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${oaBase()}/chat/completions`, {
      method: "POST", headers: oaHeaders(),
      body: JSON.stringify({
        model, temperature, max_tokens: maxOutputTokens,
        messages: [...(sys ? [{ role: "system", content: sys }] : []), { role: "user", content: prompt }],
        ...(json ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    if ([429, 500, 502, 503].includes(res.status) && attempt < 4) {
      const wait = Number(res.headers.get("retry-after") ?? 0) * 1000 || 5000 * attempt;
      console.log(`            (LLM busy or rate-limited, waiting ${Math.round(wait / 1000)}s)`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`${provider()} ${model}: HTTP ${res.status} ${(await res.text()).slice(0, 400)}`);
    const out = await res.json();
    const text = out.choices?.[0]?.message?.content ?? "";
    if (!text) throw new Error(`${provider()} ${model}: empty answer`);
    const usage = { input: out.usage?.prompt_tokens ?? 0, output: out.usage?.completion_tokens ?? 0 };
    usage.total = out.usage?.total_tokens ?? usage.input + usage.output;
    let data = text;
    if (json) {
      const clean = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
      try { data = JSON.parse(clean); } catch { throw new Error(`${provider()} ${model}: answer is not valid JSON: ${clean.slice(0, 200)}`); }
    }
    return { data, text, usage, model };
  }
}

/**
 * One call. Returns { data, text, usage: { input, output, total }, model }.
 * json=true asks Gemini for JSON and parses it (throws if it is not valid JSON).
 */
export async function generate({ system, prompt, json = true, temperature = 0.4, maxOutputTokens = 8192 }) {
  if (oaBase()) return oaGenerate({ system, prompt, json, temperature, maxOutputTokens });
  const model = await resolveModel();
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature, maxOutputTokens, ...(json ? { responseMimeType: "application/json" } : {}) },
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
  };
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE}/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 429 || res.status === 503 || res.status === 500) {
      const info = await res.text();
      if (attempt >= 4) throw new Error(`Gemini ${model}: HTTP ${res.status} after ${attempt} tries. ${info.slice(0, 300)}`);
      const wait = Number((info.match(/"retryDelay":\s*"(\d+)s"/) ?? [])[1] ?? 0) * 1000 || 4000 * attempt;
      console.log(`            (Gemini busy or rate-limited, waiting ${Math.round(wait / 1000)}s)`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`Gemini ${model}: HTTP ${res.status} ${(await res.text()).slice(0, 400)}`);
    const out = await res.json();
    const cand = out.candidates?.[0];
    const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
    if (!text) throw new Error(`Gemini ${model}: empty answer (finishReason ${cand?.finishReason ?? "unknown"})`);
    const u = out.usageMetadata ?? {};
    const usage = { input: u.promptTokenCount ?? 0, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
    usage.total = u.totalTokenCount ?? usage.input + usage.output;
    let data = text;
    if (json) {
      const clean = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
      try { data = JSON.parse(clean); } catch { throw new Error(`Gemini ${model}: answer is not valid JSON: ${clean.slice(0, 200)}`); }
    }
    return { data, text, usage, model };
  }
}

/**
 * Input tokens of one prompt as the provider counts them, without needing an answer.
 * Gemini: the countTokens endpoint. OpenAI-compatible: a 1-token completion, reading usage.prompt_tokens.
 */
export async function countInputTokens({ system, prompt }) {
  const model = await resolveModel();
  if (oaBase()) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${oaBase()}/chat/completions`, {
        method: "POST", headers: oaHeaders(),
        body: JSON.stringify({ model, max_tokens: 1, temperature: 0, messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt }] }),
      });
      if ([429, 500, 502, 503].includes(res.status) && attempt < 4) {
        const wait = Number(res.headers.get("retry-after") ?? 0) * 1000 || 5000 * attempt;
        console.log(`            (LLM busy or rate-limited, waiting ${Math.round(wait / 1000)}s)`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!res.ok) throw new Error(`${provider()} ${model}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const out = await res.json();
      const n = out.usage?.prompt_tokens;
      if (!n) throw new Error(`${provider()} ${model}: no usage in the response`);
      return { tokens: n, model };
    }
  }
  const res = await fetch(`${BASE}/models/${model}:countTokens`, {
    method: "POST",
    headers: { "x-goog-api-key": key(), "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `${system ?? ""}\n\n${prompt}` }] }] }),
  });
  if (!res.ok) throw new Error(`Gemini ${model} countTokens: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return { tokens: (await res.json()).totalTokens, model };
}

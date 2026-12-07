// orchestrator/src/llm_check.mjs — checks the Gemini key, shows which model is used, and makes one tiny call.
import { listModels, resolveModel, generate, provider } from "./llm.mjs";
try {
  console.log(`      provider: ${provider()}`);
  const ids = await listModels();
  console.log(`OK    key works: ${ids.length} models`);
  if (provider() === "gemini") console.log(`      flash models: ${ids.filter((id) => /flash/.test(id)).join(", ") || "(none)"}`);
  else console.log(`      models: ${ids.slice(0, 30).join(", ")}`);
  const model = await resolveModel();
  console.log(`OK    model used: ${model}${process.env.GEMINI_MODEL || process.env.LLM_MODEL ? " (from .env)" : " (auto; set GEMINI_MODEL to pin it)"}`);
  const r = await generate({ prompt: 'Reply with JSON {"ok": true, "lang": "id"}', temperature: 0 });
  console.log(`OK    test call: ${JSON.stringify(r.data)}  tokens in/out ${r.usage.input}/${r.usage.output}`);
} catch (err) {
  console.log(`FAIL  ${err.message}`);
  if (/free tier is not available|billing/i.test(err.message)) {
    console.log("      Google does not give this Google Cloud project free Gemini quota. Options:");
    console.log("        a) link a billing account to the project (aistudio.google.com/billing); Google Cloud trial credits can pay for it");
    console.log("        b) use another OpenAI-compatible provider: set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL in .env");
  }
  process.exit(1);
}

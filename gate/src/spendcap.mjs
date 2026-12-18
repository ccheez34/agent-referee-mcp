// The spend cap's pure parts (design v0.6, T-20261210-005): the price file, the request the gate builds from a list of
// what is allowed, the hold (an upper bound of a call's cost, taken before the call) and the settle (the real cost, from
// the provider's usage block). No file, clock or network here: the ledger and the two doors use these.
// Anthropic is built first; a provider without an entry in the price file offers nothing.
import { createHash } from "node:crypto";

export const PRICE_FORMAT = "model-prices-v1";
export const PRICE_MAX_AGE_DAYS = 45;
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{0,79}$/;
const FOUR = ["input", "output", "cache_write", "cache_read"];
export const sha256 = (t) => createHash("sha256").update(t).digest("hex");

const isRate = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 10_000;
const isCount = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;
const dateMs = (d) => (DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ? Date.parse(`${d}T00:00:00Z`) : NaN);

/** Parses and checks a price file. Throws with every problem at once; returns the prices, with the file's sha256. */
export function parsePrices(text) {
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    throw new Error("The price file isn't valid JSON.");
  }
  const dup = duplicateKey(text);
  if (dup) throw new Error(`The price file names "${dup}" twice in one object.`);
  const problems = [];
  if (p?.format !== PRICE_FORMAT) problems.push(`format must be "${PRICE_FORMAT}".`);
  if (typeof p?.version !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(p.version)) problems.push("version must be a short name (letters, digits, . _ -): the owner's approval names it.");
  const a = p?.providers?.anthropic;
  if (!a || typeof a !== "object") problems.push("providers.anthropic must be there: it is the one provider built so far.");
  else {
    const models = a.models;
    if (!models || typeof models !== "object" || !Object.keys(models).length) problems.push("providers.anthropic.models must price at least one model.");
    else
      for (const [id, m] of Object.entries(models)) {
        const at = `providers.anthropic.models["${id}"]`;
        if (!MODEL_ID.test(id)) problems.push(`${at}: a model id is lower-case letters, digits and . _ : / -.`);
        for (const k of FOUR) if (!isRate(m?.[k])) problems.push(`${at}.${k} must be dollars per million tokens, 0 or more.`);
        if (m?.long_prompt !== undefined) {
          if (!isCount(m.long_prompt?.over_tokens, 10_000_000)) problems.push(`${at}.long_prompt.over_tokens must be a whole number of tokens.`);
          for (const k of FOUR) if (!isRate(m.long_prompt?.[k])) problems.push(`${at}.long_prompt.${k} must be dollars per million tokens.`);
        }
        if (m?.global_region !== undefined && typeof m.global_region !== "boolean") problems.push(`${at}.global_region must be true or false.`);
        if (Number.isNaN(dateMs(m?.priced_on))) problems.push(`${at}.priced_on must be the day the prices were copied, YYYY-MM-DD.`);
        if (m?.valid_until !== undefined && Number.isNaN(dateMs(m.valid_until))) problems.push(`${at}.valid_until must be YYYY-MM-DD, or left out.`);
      }
    const ws = a.web_search;
    if (ws !== undefined) {
      if (typeof ws?.version !== "string" || !/^web_search_\d{8}$/.test(ws.version)) problems.push('providers.anthropic.web_search.version must be the one pinned tool version, e.g. "web_search_20250305".');
      if (!isRate(ws?.per_search) || ws.per_search > 1) problems.push("providers.anthropic.web_search.per_search must be dollars per search.");
      if (!isCount(ws?.search_result_tokens, 1_000_000)) problems.push("providers.anthropic.web_search.search_result_tokens must be the bound for one search's results, in tokens.");
      if (!isCount(ws?.max_passes, 100)) problems.push("providers.anthropic.web_search.max_passes must be the most passes the provider makes inside one request.");
      for (const k of ["max_tokens_caps_request", "one_search_a_pass"]) if (typeof ws?.[k] !== "boolean") problems.push(`providers.anthropic.web_search.${k} must be true or false (false until a probe shows otherwise).`);
      if (Number.isNaN(dateMs(ws?.priced_on))) problems.push("providers.anthropic.web_search.priced_on must be YYYY-MM-DD.");
      if (ws?.valid_until !== undefined && Number.isNaN(dateMs(ws.valid_until))) problems.push("providers.anthropic.web_search.valid_until must be YYYY-MM-DD, or left out.");
    }
    const f = a.forced_fields ?? {};
    if (typeof f !== "object" || Array.isArray(f)) problems.push("providers.anthropic.forced_fields must map each price-changing field to the value the gate always sends.");
    else for (const k of Object.keys(f)) if (ANTHROPIC_TOP.has(k) || k === "stream") problems.push(`providers.anthropic.forced_fields.${k}: a caller's field can't be forced here.`);
  }
  if (problems.length) throw new Error(`The price file has problems, so no model is priced:\n- ${problems.join("\n- ")}`);
  return { version: p.version, sha256: sha256(text), anthropic: { models: a.models, web_search: a.web_search ?? null, forced_fields: a.forced_fields ?? {} } };
}

/** Why a priced entry can't be used today (too old, or past its last day), or null. */
export function staleReason(entry, nowMs, what) {
  if (nowMs - dateMs(entry.priced_on) > PRICE_MAX_AGE_DAYS * DAY_MS) return `${what}'s prices were copied on ${entry.priced_on}, more than ${PRICE_MAX_AGE_DAYS} days ago: the owner approves a new price file first.`;
  if (entry.valid_until && nowMs >= dateMs(entry.valid_until) + DAY_MS) return `${what}'s prices held until ${entry.valid_until}: the owner approves a new price file first.`;
  return null;
}

/** The first key named twice inside one object of a JSON text, or null. JSON.parse keeps the last silently. */
export function duplicateKey(text) {
  const stack = [];
  let i = 0;
  const n = text.length;
  let expectKey = false;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < n && text[j] !== '"') {
        if (text[j] === "\\") {
          s += text.slice(j, j + 2);
          j += 2;
        } else s += text[j++];
      }
      const top = stack[stack.length - 1];
      if (top && top.kind === "{" && expectKey) {
        const key = JSON.parse(`"${s}"`);
        if (top.keys.has(key)) return key;
        top.keys.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === "{") {
      stack.push({ kind: "{", keys: new Set() });
      expectKey = true;
    } else if (c === "[") {
      stack.push({ kind: "[" });
      expectKey = false;
    } else if (c === "}" || c === "]") {
      stack.pop();
      expectKey = false;
    } else if (c === ",") expectKey = stack[stack.length - 1]?.kind === "{";
    i++;
  }
  return null;
}

// What a caller may send (design v0.6, rule 2 and section 4b). Anything else is refused by name, at every depth.
const ANTHROPIC_TOP = new Set(["model", "max_tokens", "messages", "system", "temperature", "top_p", "top_k", "stop_sequences", "thinking", "tools", "tool_choice", "output_config"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * Builds the request the gate sends, from the caller's JSON text, or refuses. Returns { body, text, search } where text
 * is exactly what is sent and what the hold prices; search is null or { max_uses }.
 */
export function buildAnthropicRequest(callerText, prices, { maxTokensCeiling, maxUsesCeiling, nowMs }) {
  const no = (m) => {
    throw new RequestRefused(m);
  };
  if (typeof callerText !== "string" || callerText.length > 2_000_000) no("The request must be JSON text of at most 2,000,000 characters.");
  let c;
  try {
    c = JSON.parse(callerText);
  } catch {
    no("The request isn't valid JSON.");
  }
  const dup = duplicateKey(callerText);
  if (dup !== null) no(`The request names "${dup}" twice in one object, so which one counts is unclear.`);
  if (!c || typeof c !== "object" || Array.isArray(c)) no("The request must be a JSON object.");
  for (const k of Object.keys(c)) if (!ANTHROPIC_TOP.has(k)) no(`"${k}" isn't allowed through the gate${k === "stream" ? " (streams are refused)" : ""}.`);
  const model = prices.anthropic.models[c.model];
  if (typeof c.model !== "string" || !model) no(`The model "${String(c.model).slice(0, 80)}" isn't in the approved price file, so it isn't priced.`);
  const stale = staleReason(model, nowMs, c.model);
  if (stale) no(stale);
  if (!Number.isInteger(c.max_tokens) || c.max_tokens < 1 || c.max_tokens > maxTokensCeiling) no(`max_tokens is required, a whole number from 1 to ${maxTokensCeiling}.`);
  const body = { model: c.model, max_tokens: c.max_tokens };
  let cached = false;
  const cacheOk = (cc, at) => {
    if (cc === undefined) return undefined;
    if (!cc || typeof cc !== "object" || Array.isArray(cc)) no(`${at}.cache_control must be an object.`);
    for (const k of Object.keys(cc)) if (k !== "type" && k !== "ttl") no(`${at}.cache_control.${k} isn't allowed.`);
    if (cc.type !== "ephemeral") no(`${at}.cache_control.type must be "ephemeral".`);
    if (cc.ttl !== undefined && cc.ttl !== "5m") no(`${at}.cache_control.ttl: only "5m" is priced.`);
    cached = true;
    return { type: "ephemeral" };
  };
  const only = (o, keys, at) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) no(`${at} must be an object.`);
    for (const k of Object.keys(o)) if (!keys.includes(k)) no(`${at}.${k} isn't allowed.`);
  };
  const str = (v, at, max = 1_000_000) => {
    if (typeof v !== "string" || v.length > max) no(`${at} must be text.`);
    return v;
  };
  const textBlock = (b, at) => {
    only(b, ["type", "text", "cache_control"], at);
    const out = { type: "text", text: str(b.text, `${at}.text`) };
    const cc = cacheOk(b.cache_control, at);
    if (cc) out.cache_control = cc;
    return out;
  };
  const block = (b, at, role) => {
    const t = b?.type;
    if (t === "text") return textBlock(b, at);
    if (t === "tool_use" && role === "assistant") {
      only(b, ["type", "id", "name", "input", "cache_control"], at);
      if (!b.input || typeof b.input !== "object" || Array.isArray(b.input)) no(`${at}.input must be an object.`);
      const out = { type: "tool_use", id: str(b.id, `${at}.id`, 200), name: str(b.name, `${at}.name`, 200), input: b.input };
      const cc = cacheOk(b.cache_control, at);
      if (cc) out.cache_control = cc;
      return out;
    }
    if (t === "tool_result" && role === "user") {
      only(b, ["type", "tool_use_id", "content", "is_error", "cache_control"], at);
      const out = { type: "tool_result", tool_use_id: str(b.tool_use_id, `${at}.tool_use_id`, 200) };
      if (b.content !== undefined) out.content = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x, i) => (x?.type === "text" ? textBlock(x, `${at}.content[${i}]`) : no(`${at}.content[${i}]: only text is allowed inside a tool's result (an image or a file there can be many tokens).`))) : no(`${at}.content must be text or text blocks.`);
      if (b.is_error !== undefined) {
        if (typeof b.is_error !== "boolean") no(`${at}.is_error must be true or false.`);
        out.is_error = b.is_error;
      }
      const cc = cacheOk(b.cache_control, at);
      if (cc) out.cache_control = cc;
      return out;
    }
    if (t === "thinking" && role === "assistant") {
      only(b, ["type", "thinking", "signature"], at);
      return { type: "thinking", thinking: str(b.thinking, `${at}.thinking`), signature: str(b.signature, `${at}.signature`, 100_000) };
    }
    if (t === "redacted_thinking" && role === "assistant") {
      only(b, ["type", "data"], at);
      return { type: "redacted_thinking", data: str(b.data, `${at}.data`) };
    }
    return no(`${at}: a "${String(t).slice(0, 40)}" block isn't allowed here${/search|image|document|server_tool/.test(String(t)) ? " (until a probe shows how it is counted)" : ""}.`);
  };
  if (!Array.isArray(c.messages) || !c.messages.length || c.messages.length > 1000) no("messages must be a list of 1 to 1000 turns.");
  body.messages = c.messages.map((m, i) => {
    const at = `messages[${i}]`;
    only(m, ["role", "content"], at);
    if (m.role !== "user" && m.role !== "assistant") no(`${at}.role must be "user" or "assistant".`);
    if (typeof m.content === "string") return { role: m.role, content: m.content };
    if (!Array.isArray(m.content) || !m.content.length) no(`${at}.content must be text or a list of blocks.`);
    return { role: m.role, content: m.content.map((b, j) => block(b, `${at}.content[${j}]`, m.role)) };
  });
  if (c.system !== undefined) body.system = typeof c.system === "string" ? c.system : Array.isArray(c.system) ? c.system.map((b, i) => textBlock(b, `system[${i}]`)) : no("system must be text or text blocks.");
  for (const k of ["temperature", "top_p"]) if (c[k] !== undefined) body[k] = typeof c[k] === "number" && c[k] >= 0 && c[k] <= 1 ? c[k] : no(`${k} must be a number from 0 to 1.`);
  if (c.top_k !== undefined) body.top_k = Number.isInteger(c.top_k) && c.top_k >= 0 ? c.top_k : no("top_k must be a whole number.");
  if (c.stop_sequences !== undefined) body.stop_sequences = Array.isArray(c.stop_sequences) && c.stop_sequences.length <= 8 ? c.stop_sequences.map((s, i) => str(s, `stop_sequences[${i}]`, 200)) : no("stop_sequences must be a list of at most 8 texts.");
  if (c.thinking !== undefined) {
    const t = c.thinking;
    only(t, ["type", "budget_tokens", "display"], "thinking");
    if (t.display !== undefined && t.display !== "summarized" && t.display !== "omitted") no('thinking.display must be "summarized" or "omitted".');
    if (t.type === "enabled") {
      if (!Number.isInteger(t.budget_tokens) || t.budget_tokens < 1024 || t.budget_tokens >= c.max_tokens) no("thinking.budget_tokens must be at least 1024 and less than max_tokens, so the thinking stays inside the cap.");
    } else if (t.type === "disabled" || t.type === "adaptive") {
      if (t.budget_tokens !== undefined) no(`thinking.budget_tokens goes with "enabled" only.`);
    } else no('thinking.type must be "enabled", "adaptive" or "disabled".');
    body.thinking = { ...t };
  }
  if (c.output_config !== undefined) {
    only(c.output_config, ["effort"], "output_config");
    if (!EFFORTS.has(c.output_config.effort)) no("output_config.effort must be low, medium, high, xhigh or max.");
    body.output_config = { effort: c.output_config.effort };
  }
  let search = null;
  if (c.tools !== undefined) {
    if (!Array.isArray(c.tools) || c.tools.length > 64) no("tools must be a list of at most 64 tools.");
    const ws = prices.anthropic.web_search;
    body.tools = c.tools.map((t, i) => {
      const at = `tools[${i}]`;
      if (t?.type === undefined || t?.type === "custom") {
        only(t, ["type", "name", "description", "input_schema", "cache_control"], at);
        if (typeof t.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)) no(`${at}.name must be 1 to 64 letters, digits, _ or -.`);
        if (!t.input_schema || typeof t.input_schema !== "object" || Array.isArray(t.input_schema)) no(`${at}.input_schema must be an object.`);
        const out = { name: t.name, input_schema: t.input_schema };
        if (t.description !== undefined) out.description = str(t.description, `${at}.description`, 100_000);
        const cc = cacheOk(t.cache_control, at);
        if (cc) out.cache_control = cc;
        return out;
      }
      if (ws && t.type === ws.version) {
        if (search) no("Only one web search tool is allowed.");
        only(t, ["type", "name", "max_uses", "allowed_domains", "blocked_domains", "user_location"], at);
        if (t.name !== "web_search") no(`${at}.name must be "web_search".`);
        if (!Number.isInteger(t.max_uses) || t.max_uses < 1 || t.max_uses > maxUsesCeiling) no(`${at}.max_uses is required, a whole number from 1 to ${maxUsesCeiling}: it sets the hold.`);
        const stale = staleReason(ws, nowMs, "web search");
        if (stale) no(stale);
        search = { max_uses: t.max_uses };
        const out = { type: t.type, name: "web_search", max_uses: t.max_uses };
        for (const k of ["allowed_domains", "blocked_domains"]) if (t[k] !== undefined) out[k] = Array.isArray(t[k]) && t[k].length <= 100 ? t[k].map((d, j) => str(d, `${at}.${k}[${j}]`, 253)) : no(`${at}.${k} must be a list of domains.`);
        if (t.user_location !== undefined) {
          only(t.user_location, ["type", "city", "region", "country", "timezone"], `${at}.user_location`);
          out.user_location = { ...t.user_location };
        }
        return out;
      }
      return no(`${at}: the tool type "${String(t?.type).slice(0, 40)}" isn't allowed (a tool that runs on the provider's side costs what nobody priced).`);
    });
  }
  if (c.tool_choice !== undefined) {
    only(c.tool_choice, ["type", "name", "disable_parallel_tool_use"], "tool_choice");
    if (!["auto", "any", "tool", "none"].includes(c.tool_choice.type)) no("tool_choice.type must be auto, any, tool or none.");
    body.tool_choice = { ...c.tool_choice };
  }
  Object.assign(body, prices.anthropic.forced_fields);
  const text = JSON.stringify(body);
  return { body, text, search, cached, model: c.model };
}

export class RequestRefused extends Error {}

/** Dollars, rounded up to the micro-dollar the ledger keeps. */
const usd = (tokens, perMillion) => (tokens * perMillion) / 1e6;
export const toMicro = (dollars) => Math.ceil(dollars * 1e6 - 1e-6);

/**
 * The hold: an upper bound of the call's cost (design v0.6, rule 3). bytes is the length of the request as sent, in
 * UTF-8 bytes; one token a byte, plus 1,000 for what the provider adds.
 */
export function holdAnthropic({ bytes, maxTokens, search, cached }, model, ws) {
  const B = bytes + 1000;
  const M = maxTokens;
  let input;
  let output;
  let perSearch = 0;
  if (!search) {
    input = B;
    output = M;
  } else {
    const n = search.max_uses;
    const P = ws.max_passes;
    const readings = ws.one_search_a_pass ? (n * (n + 1)) / 2 + n * Math.max(0, P - n - 1) : n * (P - 1);
    const words = ws.max_tokens_caps_request ? (P - 1) * M : ((P * (P - 1)) / 2) * M;
    input = P * B + ws.search_result_tokens * readings + words;
    output = ws.max_tokens_caps_request ? M : P * M;
    perSearch = n * ws.per_search;
  }
  const long = model.long_prompt && input > model.long_prompt.over_tokens ? model.long_prompt : null;
  const r = long ?? model;
  const inRate = cached ? r.cache_write : r.input;
  const geo = model.global_region === false ? 1.1 : 1;
  const dollars = (usd(input, inRate) + usd(output, r.output)) * geo + perSearch;
  return { micro: toMicro(dollars), input_tokens: input, output_tokens: output, long: Boolean(long) };
}

/**
 * The settle: the real cost from the provider's usage block (design v0.6, rule 4). Returns { micro, alarms }; with an
 * alarm, the caller spends the larger of the hold and this cost.
 */
export function settleAnthropic(usage, modelId, prices, { searchAllowed = 0, expected = {} } = {}) {
  const alarms = [];
  const price = (u, id) => {
    const m = prices.anthropic.models[id];
    if (!m) {
      alarms.push(`the reply names the model "${String(id).slice(0, 80)}", which isn't priced`);
      return 0;
    }
    if (!u || typeof u !== "object") {
      alarms.push("a usage entry isn't an object");
      return 0;
    }
    const n = (k) => (Number.isInteger(u[k]) && u[k] >= 0 ? u[k] : (u[k] === undefined ? 0 : (alarms.push(`usage.${k} isn't a count`), 0)));
    const inT = n("input_tokens");
    const cw = n("cache_creation_input_tokens");
    const cr = n("cache_read_input_tokens");
    const out = n("output_tokens");
    const cc = u.cache_creation;
    if (cc && typeof cc === "object" && Number.isInteger(cc.ephemeral_1h_input_tokens) && cc.ephemeral_1h_input_tokens > 0) alarms.push("an hour-long cache write, which isn't priced");
    const all = inT + cw + cr;
    const r = m.long_prompt && all > m.long_prompt.over_tokens ? m.long_prompt : m;
    const geo = m.global_region === false ? 1.1 : 1;
    return (usd(inT, r.input) + usd(cw, r.cache_write) + usd(cr, r.cache_read) + usd(out, r.output)) * geo;
  };
  let dollars;
  const its = usage?.iterations;
  const top = price(usage, modelId);
  if (Array.isArray(its) && its.length) {
    let sum = 0;
    for (const it of its) {
      if (it?.type !== undefined && it.type !== "message") alarms.push(`an iteration of kind "${String(it.type).slice(0, 40)}"`);
      sum += price(it, it?.model ?? modelId);
    }
    dollars = Math.max(top, sum);
  } else dollars = top;
  const searches = usage?.server_tool_use?.web_search_requests ?? 0;
  if (!Number.isInteger(searches) || searches < 0) alarms.push("server_tool_use.web_search_requests isn't a count");
  else {
    if (searches > searchAllowed) alarms.push(`${searches} searches, more than the ${searchAllowed} allowed`);
    if (searches && prices.anthropic.web_search) dollars += searches * prices.anthropic.web_search.per_search;
  }
  const fetches = usage?.server_tool_use?.web_fetch_requests ?? 0;
  if (fetches) alarms.push(`${fetches} web fetches, which aren't priced`);
  for (const [k, v] of Object.entries(expected)) if (usage?.[k] !== undefined && usage[k] !== v) alarms.push(`usage.${k} is "${String(usage[k]).slice(0, 40)}", not "${v}"`);
  return { micro: toMicro(dollars), alarms };
}

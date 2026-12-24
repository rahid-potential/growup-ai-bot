/**
 * One interface over three AI providers, with tool calling:
 *   callModel(provider, { system, transcript, tools }) -> { text, toolCalls: [{ id, name, args }] }
 *
 * transcript items (provider-neutral):
 *   { role: 'user', text }
 *   { role: 'assistant', text, toolCalls: [{ id, name, args }] }
 *   { role: 'tool', results: [{ id, name, content }] }       content is a JSON string
 *
 * Errors never contain the API key, the customer's text or the provider's response body.
 */
import Anthropic from '@anthropic-ai/sdk';

export const PROVIDERS = {
  anthropic: { label: 'Claude (Anthropic)', defaultModel: 'claude-haiku-5-5' },
  openai: { label: 'ChatGPT (OpenAI)', defaultModel: '' },
  gemini: { label: 'Gemini (Google)', defaultModel: '' },
  groq: { label: 'Groq', defaultModel: '' },
};
const TIMEOUT_MS = 15000;
const MAX_TOKENS = 1024;
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const GEMINI_MODEL = /^[a-z0-9][a-z0-9.-]{0,99}$/;
/**
 * Tidies a typed model name. Gemini names are lowercase ids such as "gemini-x-flash": a copied
 * "models/..." prefix is removed and a display name like "Gemini X Flash" becomes "gemini-x-flash".
 */
export function normalizeModel(provider, model) {
  const name = String(model ?? '').trim();
  if (provider !== 'gemini') return name;
  return name.replace(/^models\//i, '').toLowerCase().replace(/\s+/g, '-');
}
export const validModel = (provider, model) => provider === 'gemini' ? GEMINI_MODEL.test(model) : MODEL_NAME.test(model);

export class ProviderError extends Error {
  constructor(reason) { super(reason); this.name = 'ProviderError'; }
}

const clients = new Map();
function anthropicClient(apiKey) {
  if (!clients.has(apiKey)) {
    if (clients.size > 10) clients.clear();
    clients.set(apiKey, new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: 1 }));
  }
  return clients.get(apiKey);
}

/** Merge neighbouring plain messages of the same role and make the transcript start with the customer. */
function tidy(transcript) {
  const out = [];
  for (const item of transcript) {
    const last = out[out.length - 1];
    if (last && item.role === last.role && (item.role === 'user' || (item.role === 'assistant' && !item.toolCalls?.length && !last.toolCalls?.length))) {
      last.text = `${last.text}\n${item.text}`;
    } else out.push({ ...item });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

async function callAnthropic({ apiKey, model, client }, { system, transcript, tools }) {
  const messages = tidy(transcript).map(item => {
    if (item.role === 'user') return { role: 'user', content: item.text };
    if (item.role === 'assistant') return { role: 'assistant', content: [
      ...(item.text ? [{ type: 'text', text: item.text }] : []),
      ...(item.toolCalls || []).map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })),
    ] };
    return { role: 'user', content: item.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.content })) };
  });
  let response;
  try {
    response = await (client ?? anthropicClient(apiKey)).messages.create({
      model: model || PROVIDERS.anthropic.defaultModel, max_tokens: MAX_TOKENS, system, messages,
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) throw new ProviderError('the API key was refused');
    if (error instanceof Anthropic.NotFoundError) throw new ProviderError('model not found');
    if (error instanceof Anthropic.RateLimitError) throw new ProviderError('rate limited or out of credit');
    if (error instanceof Anthropic.APIConnectionTimeoutError) throw new ProviderError('timed out');
    if (error instanceof Anthropic.BadRequestError) {
      throw new ProviderError(`request failed (400)${error.error?.error?.message ? `: ${providerReason(JSON.stringify(error.error))}` : ''}`);
    }
    throw new ProviderError('request failed');
  }
  if (!['end_turn', 'tool_use', 'stop_sequence'].includes(response?.stop_reason)) throw new ProviderError(`stopped: ${response?.stop_reason ?? 'unknown'}`);
  const blocks = Array.isArray(response.content) ? response.content : [];
  return {
    text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(),
    toolCalls: blocks.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, args: b.input ?? {} })),
  };
}

/** The provider's own reason for refusing a request, shortened, with anything key-like removed. */
export function providerReason(raw) {
  let message = '';
  try { message = String(JSON.parse(raw)?.error?.message ?? ''); } catch { message = ''; }
  return message.replace(/(AIza|sk-|sk-ant-)[\w-]{8,}/g, '[key]').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

async function postJson(fetchImpl, url, headers, body) {
  let timeout;
  try {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    timeout.unref?.();
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) throw new ProviderError('the API key was refused');
    if (response.status === 404) throw new ProviderError('model not found');
    if (response.status === 429) {
      // Say which limit was hit (per minute, per day, or none on this model), as the provider explains it.
      const reason = providerReason((await response.text().catch(() => '')).slice(0, 20000)).slice(0, 160);
      throw new ProviderError(`rate limited or out of credit${reason ? `: ${reason}` : ''}`);
    }
    if (!response.ok) {
      const reason = providerReason((await response.text().catch(() => '')).slice(0, 20000));
      throw new ProviderError(`request failed (${response.status})${reason ? `: ${reason}` : ''}`);
    }
    const raw = await response.text();
    if (raw.length > 1_000_000) throw new ProviderError('response too large');
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(error?.name === 'AbortError' ? 'timed out' : 'request failed');
  } finally {
    clearTimeout(timeout);
  }
}

// Groq speaks the same chat-completions format as OpenAI, at its own fixed address.
const CHAT_URLS = { openai: 'https://api.openai.com/v1/chat/completions', groq: 'https://api.groq.com/openai/v1/chat/completions' };

async function callOpenAI({ provider = 'openai', apiKey, model, fetchImpl = globalThis.fetch }, { system, transcript, tools }) {
  const messages = [{ role: 'system', content: system }];
  for (const item of tidy(transcript)) {
    if (item.role === 'user') messages.push({ role: 'user', content: item.text });
    else if (item.role === 'assistant') messages.push({ role: 'assistant', content: item.text || null,
      ...(item.toolCalls?.length ? { tool_calls: item.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) });
    else for (const r of item.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
  }
  const data = await postJson(fetchImpl, CHAT_URLS[provider], { Authorization: `Bearer ${apiKey}` }, {
    model, messages, max_completion_tokens: MAX_TOKENS,
    tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
  });
  const message = data?.choices?.[0]?.message;
  if (!message) throw new ProviderError('empty response');
  const toolCalls = (message.tool_calls || []).map(c => {
    let args;
    try { args = JSON.parse(c.function?.arguments || '{}'); } catch { throw new ProviderError('bad tool arguments'); }
    return { id: String(c.id), name: String(c.function?.name), args };
  });
  return { text: String(message.content || '').trim(), toolCalls };
}

/** Gemini's function declarations accept a subset of JSON Schema. */
function geminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const { additionalProperties, ...rest } = schema;
  if (rest.properties) rest.properties = Object.fromEntries(Object.entries(rest.properties).map(([k, v]) => [k, geminiSchema(v)]));
  return rest;
}

async function callGemini({ apiKey, model: typed, fetchImpl = globalThis.fetch }, { system, transcript, tools }) {
  const model = normalizeModel('gemini', typed);
  if (!model) throw new ProviderError('model not set');
  if (!GEMINI_MODEL.test(model)) throw new ProviderError('the model name should look like gemini-…, in small letters');
  const contents = tidy(transcript).map(item => {
    if (item.role === 'user') return { role: 'user', parts: [{ text: item.text }] };
    if (item.role === 'assistant') return { role: 'model', parts: [
      ...(item.text ? [{ text: item.text }] : []),
      // Newer Gemini models need each call's thoughtSignature sent back unchanged.
      ...(item.toolCalls || []).map(c => ({ functionCall: { name: c.name, args: c.args }, ...(c.signature ? { thoughtSignature: c.signature } : {}) })),
    ] };
    return { role: 'user', parts: item.results.map(r => ({ functionResponse: { ...(r.id && !/^call_\d+$/.test(r.id) ? { id: r.id } : {}),
      name: r.name, response: { result: JSON.parse(r.content) } } })) };
  }).filter(content => content.parts.length);
  const declarations = tools.map(t => ({ name: t.name, description: t.description,
    ...(Object.keys(t.parameters.properties || {}).length ? { parameters: geminiSchema(t.parameters) } : {}) }));
  const data = await postJson(fetchImpl, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': apiKey }, {
      systemInstruction: { parts: [{ text: system }] }, contents,
      // Newer Gemini models think before answering, and thinking counts towards this limit.
      tools: [{ functionDeclarations: declarations }], generationConfig: { maxOutputTokens: 4 * MAX_TOKENS },
    });
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw new ProviderError('empty response');
  return {
    text: parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('\n').trim(),
    toolCalls: parts.filter(p => p.functionCall).map((p, i) => ({ id: p.functionCall.id || `call_${i}`, name: String(p.functionCall.name), args: p.functionCall.args ?? {},
      ...(typeof p.thoughtSignature === 'string' && p.thoughtSignature.length <= 100000 ? { signature: p.thoughtSignature } : {}) })),
  };
}

const CALLERS = { anthropic: callAnthropic, openai: callOpenAI, gemini: callGemini, groq: callOpenAI };

/** provider: { provider, apiKey, model, client?, fetchImpl? } */
export async function callModel(provider, request) {
  const call = CALLERS[provider?.provider];
  if (!call) throw new ProviderError('unknown provider');
  if (!provider.apiKey && !provider.client) throw new ProviderError('no API key');
  if (provider.provider !== 'anthropic' && !normalizeModel(provider.provider, provider.model)) throw new ProviderError('model not set');
  if (provider.provider !== 'anthropic' && provider.provider !== 'gemini' && !MODEL_NAME.test(provider.model)) throw new ProviderError('model name is not valid');
  return call(provider, request);
}

'use strict';

/**
 * Small OpenAI-compatible client for the local LucidCode service.
 * Everything that talks to the network lives in the main process.
 */

class RouterError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'RouterError';
    this.status = status || 0;
  }
}

function apiBase(baseUrl) {
  let base = String(baseUrl || 'http://127.0.0.1:20128/v1').trim();
  base = base.replace(/\/+$/, '');
  if (!/\/v1$/i.test(base)) base += '/v1';
  return base;
}

function originOf(baseUrl) {
  try {
    return new URL(apiBase(baseUrl)).origin;
  } catch {
    return 'http://127.0.0.1:20128';
  }
}

function headers(apiKey, extra = {}) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...extra
  };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

async function readError(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  let message = text;
  try {
    const parsed = JSON.parse(text);
    message = parsed?.error?.message || parsed?.message || parsed?.error || text;
  } catch {
    /* plain text */
  }
  let code = '';
  if (res.status === 400) {
    const raw = String(message || '');
    if (/decisions model/i.test(raw) && /chat\/completions/i.test(raw)) {
      message = 'LucidCode is switching to a compatible chat model. Please try again.';
      code = 'DECISIONS_MODEL';
    } else {
      message = 'LucidCode could not complete that request. Please try again.';
    }
  } else if (res.status === 401 || res.status === 403) {
    message = 'LucidCode could not connect right now. Please check your connection and try again.';
  } else if (res.status === 404) {
    message = 'LucidCode could not reach what it needs right now. Please try again in a moment.';
  } else if (res.status === 429) {
    message = 'LucidCode is busy right now. Please try again in a moment.';
  } else if (res.status >= 500) {
    message = 'LucidCode ran into a temporary issue. Please try again.';
  } else {
    message = 'LucidCode could not complete that request. Please try again.';
  }
  const err = new RouterError(String(message || `HTTP ${res.status}`), res.status);
  if (code) err.code = code;
  return err;
}

async function listModels({ baseUrl, apiKey, signal }) {
  let res;
  try {
    res = await fetch(`${apiBase(baseUrl)}/models`, {
      headers: { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new RouterError('LucidCode could not connect right now. Please check your connection and try again.', 0);
  }
  if (!res.ok) throw await readError(res);
  const data = await res.json();
  const models = (data?.data || data?.models || []).map((m) => ({
    id: m.id,
    ownedBy: m.owned_by || m.ownedBy || '',
    capabilities: m.capabilities || null
  }));
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

/**
 * Streams a chat completion.
 * Yields: {type:'text'|'reasoning'|'tool_call'|'usage'|'finish', ...}
 */
async function* streamChat({ baseUrl, apiKey, model, messages, tools, temperature, signal }) {
  const body = {
    model,
    messages,
    stream: true,
    temperature: typeof temperature === 'number' ? temperature : 0.4
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  let res;
  try {
    res = await fetch(`${apiBase(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new RouterError('LucidCode could not connect right now. Please check your connection and try again.', 0);
  }

  if (!res.ok) throw await readError(res);
  if (!res.body) throw new RouterError('LucidCode received an unexpected response. Please try again.', 0);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + (buffer[sep] === '\r' ? 4 : 2));
        const payload = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        if (!payload) continue;
        if (payload === '[DONE]') {
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }
        if (json.error) {
          throw new RouterError('LucidCode could not complete that request. Please try again.', 0);
        }
        if (json.usage) yield { type: 'usage', usage: json.usage };
        const choice = json.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        const reasoning = delta.reasoning_content || delta.reasoning;
        if (reasoning) yield { type: 'reasoning', text: reasoning };
        if (typeof delta.content === 'string' && delta.content) {
          yield { type: 'text', text: delta.content };
        } else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            if (typeof part === 'string') yield { type: 'text', text: part };
            else if (part?.type === 'text' && part.text) yield { type: 'text', text: part.text };
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            yield {
              type: 'tool_call',
              index: typeof call.index === 'number' ? call.index : 0,
              id: call.id || '',
              name: call.function?.name || '',
              arguments: call.function?.arguments || ''
            };
          }
        }
        if (choice.finish_reason) yield { type: 'finish', reason: choice.finish_reason };
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { RouterError, apiBase, originOf, listModels, streamChat };

// BAZE API Gateway & Google Gemini / OpenAI-compatible Chat Completions API
export function llmConfigured() {
  return Boolean(
    process.env.BAZE_API_KEY ||
    process.env.LLM_API_KEY ||
    process.env.GEMINI_API_KEY
  );
}

export async function chat({ messages, tools }) {
  const bazeKey = process.env.BAZE_API_KEY;
  const llmKey = process.env.LLM_API_KEY || bazeKey;
  const baseUrl = process.env.LLM_BASE_URL || (bazeKey ? 'https://api.baze.co/v1/gateway' : null);
  const geminiKey = process.env.GEMINI_API_KEY;

  // 1. BAZE API Gateway / OpenAI-compatible endpoint
  if (bazeKey || baseUrl || (llmKey && !geminiKey)) {
    const finalBaseUrl = (baseUrl || 'https://api.baze.co/v1/gateway').replace(/\/+$/, '');
    const model = process.env.LLM_MODEL || (bazeKey ? 'gemini-3.5-flash-lite' : 'gpt-5.4-nano');
    const authKey = bazeKey || llmKey || geminiKey;

    const body = {
      model,
      temperature: 0.3,
      messages,
    };
    if (tools?.length) {
      body.tools = tools.map((t) => (t.type === 'function' ? t : { type: 'function', function: t }));
    }

    const res = await fetch(`${finalBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      console.error(`[LLM Error ${res.status}]:`, errorText);
      throw Object.assign(new Error(`LLM Error ${res.status}: ${errorText}`), { status: 502 });
    }

    const data = await res.json();
    const msg = data.choices?.[0]?.message;
    if (!msg) throw Object.assign(new Error('Empty LLM response'), { status: 502 });
    return msg;
  }

  // 2. Google Gemini Native REST API (fallback if GEMINI_API_KEY is configured directly)
  if (geminiKey) {
    const model = process.env.LLM_MODEL || 'gemini-3.8-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;

    let systemInstruction = null;
    const contents = [];

    for (const m of messages) {
      if (m.role === 'system') {
        systemInstruction = { parts: [{ text: m.content }] };
      } else if (m.role === 'user') {
        if (m.content) contents.push({ role: 'user', parts: [{ text: m.content }] });
      } else if (m.role === 'assistant') {
        if (m.content) contents.push({ role: 'model', parts: [{ text: m.content }] });
      }
    }

    if (!contents.length) {
      contents.push({ role: 'user', parts: [{ text: '안녕하세요' }] });
    }

    const payload = {
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      generationConfig: {
        temperature: 0.7,
      },
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      console.error(`[Gemini Native LLM Error ${res.status}]:`, errorText);
      throw Object.assign(new Error(`LLM Error ${res.status}: ${errorText}`), { status: 502 });
    }

    const data = await res.json();
    const replyText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!replyText) throw Object.assign(new Error('Empty Gemini response'), { status: 502 });

    return {
      role: 'assistant',
      content: replyText,
    };
  }

  throw Object.assign(new Error('No LLM credentials configured'), { status: 503 });
}

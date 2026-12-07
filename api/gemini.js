let cachedWorkingModel = null;
let cachedGroqModel = null;
let keyCursor = 0;
let groqKeyCursor = 0;

function parseMultiKeys(rawValue) {
  return String(rawValue || '')
    .split(/[\n,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

function getGeminiApiKeys(extraKeys) {
  return [
    ...new Set([
      ...parseMultiKeys(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''),
      ...parseMultiKeys(extraKeys || ''),
    ]),
  ];
}

function getGroqApiKeys(extraKeys) {
  return [
    ...new Set([
      ...parseMultiKeys(process.env.GROQ_API_KEY || ''),
      ...parseMultiKeys(extraKeys || ''),
    ]),
  ];
}

function parseJsonSafely(rawText) {
  if (typeof rawText !== 'string') return rawText;
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Respons AI tidak berbentuk JSON valid.');
  }
}

function buildPayloadForModel(modelName, systemPrompt, userPrompt, responseSchema, fastMode = true) {
  const lower = modelName.toLowerCase();
  const speedDirective =
    '\n\nATURAN KECEPATAN: Susun konten secara tajam, langsung ke inti HOTS, dan padat tanpa kalimat basa-basi.';

  const generationConfig = {
    temperature: 0.65,
    responseMimeType: 'application/json',
    responseSchema: responseSchema || undefined,
  };

  if (fastMode) {
    if (lower.includes('2.5-flash')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    } else if (lower.includes('gemini-3')) {
      generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    }
  }

  return {
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    systemInstruction: {
      parts: [{ text: `${systemPrompt || 'Anda adalah penyusun soal TKA profesional.'}${speedDirective}` }],
    },
    generationConfig,
  };
}

async function callGroqFallback(groqKey, systemPrompt, userPrompt, timeoutMs = 4500) {
  const schemaInstruction = `\n\nWAJIB keluarkan HANYA JSON valid dengan format persis (kelompokkan 2-3 soal berurutan menggunakan kode stimulusGroup yang sama, misalnya G1 lalu G2, dengan stimulusText identik di dalam kelompok yang sama):
{"items":[{"stimulusGroup":"G1","stimulusTitle":"Judul Naskah Stimulus","stimulusText":"Teks naskah stimulus kontekstual 2-3 paragraf yang kaya data dan digunakan bersama untuk 2-3 soal berurutan.","deepLearningPhase":"...","graduateDimension":"...","material":"...","stimulusType":"...","indicator":"...","cognitiveLevel":"L2 - Aplikasi (C3) atau L3 - Penalaran (C4)","questionType":"PG atau PG_KOMPLEKS atau BENAR_SALAH","questionText":"Pokok pertanyaan spesifik butir ini tanpa mengulang naskah stimulus","optionStructureSummary":"...","options":["opsi 1","opsi 2","opsi 3","opsi 4","opsi 5"],"correctPgIndex":0,"correctMultiIndices":[0,1],"correctBsBooleans":[true,false,true,false,true]}]}`;

  const modelsToTry = [
    ...new Set([
      ...(cachedGroqModel ? [cachedGroqModel] : []),
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'meta-llama/llama-4-scout-17b-16e-instruct',
    ]),
  ];

  let lastGroqErr = 'Tidak ada model Groq yang merespons.';

  for (const modelName of modelsToTry) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const messages = [
        {
          role: 'system',
          content: `${systemPrompt || 'Anda adalah penyusun soal TKA profesional.'}${schemaInstruction}`,
        },
        { role: 'user', content: userPrompt },
      ];

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: modelName,
          temperature: 0.65,
          response_format: { type: 'json_object' },
          messages,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        lastGroqErr = data?.error?.message || `Groq HTTP ${res.status}`;
        if (cachedGroqModel === modelName) cachedGroqModel = null;
        if (res.status === 401 || res.status === 429) throw new Error(lastGroqErr);
        continue;
      }

      const rawText = data?.choices?.[0]?.message?.content || '';
      const parsed = parseJsonSafely(rawText);
      cachedGroqModel = modelName;
      return { model: modelName, parsed };
    } catch (err) {
      lastGroqErr = err?.name === 'AbortError' ? `Groq ${modelName} timeout.` : err?.message || lastGroqErr;
      if (String(lastGroqErr).toLowerCase().includes('invalid api key')) throw new Error(lastGroqErr);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw new Error(lastGroqErr);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  const geminiKeys = getGeminiApiKeys(body.apiKey || body.geminiApiKey);
  const groqKeys = getGroqApiKeys(body.groqApiKey);

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      hasKey: geminiKeys.length > 0 || groqKeys.length > 0,
      geminiKeyCount: geminiKeys.length,
      hasGroqFallback: groqKeys.length > 0,
      groqKeyCount: groqKeys.length,
      activeModel: cachedWorkingModel,
      activeGroqModel: cachedGroqModel,
      message: 'Server API TKA siap digunakan.',
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Metode tidak diizinkan.' });

  if (geminiKeys.length === 0 && groqKeys.length === 0) {
    return res.status(500).json({
      ok: false,
      error: 'GEMINI_API_KEY atau GROQ_API_KEY belum dipasang di Environment Variables Vercel.',
    });
  }

  const startedAt = Date.now();
  const MAX_TOTAL_MS = 8500;

  try {
    const { systemPrompt, userPrompt, responseSchema } = body;
    if (!userPrompt) return res.status(400).json({ ok: false, error: 'Prompt tidak boleh kosong.' });

    let lastError = 'Gagal menghubungi layanan AI.';
    let lastStatus = 502;

    if (geminiKeys.length > 0) {
      const models = [...new Set([...(cachedWorkingModel ? [cachedWorkingModel] : []), 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])];
      const activeKey = geminiKeys[keyCursor % geminiKeys.length];
      keyCursor = (keyCursor + 1) % geminiKeys.length;

      for (const modelName of models) {
        const elapsed = Date.now() - startedAt;
        if (elapsed > 4500 && groqKeys.length > 0) break;

        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(activeKey)}`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), groqKeys.length > 0 ? 4200 : 8000);

        try {
          const googleRes = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify(buildPayloadForModel(modelName, systemPrompt, userPrompt, responseSchema, true)),
          });

          const data = await googleRes.json().catch(() => ({}));
          if (!googleRes.ok) {
            lastStatus = googleRes.status;
            lastError = data?.error?.message || `HTTP ${googleRes.status}`;
            if (cachedWorkingModel === modelName) cachedWorkingModel = null;
            continue;
          }

          const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const parsed = parseJsonSafely(rawText);
          cachedWorkingModel = modelName;
          return res.status(200).json({ ok: true, model: modelName, result: parsed });
        } catch (attemptErr) {
          if (cachedWorkingModel === modelName) cachedWorkingModel = null;
          lastStatus = attemptErr?.name === 'AbortError' ? 504 : 502;
          lastError = attemptErr?.name === 'AbortError' ? `Gemini ${modelName} timeout.` : attemptErr?.message || lastError;
        } finally {
          clearTimeout(timeoutId);
        }
      }
    }

    if (groqKeys.length > 0 && Date.now() - startedAt < MAX_TOTAL_MS) {
      const activeGroqKey = groqKeys[groqKeyCursor % groqKeys.length];
      groqKeyCursor = (groqKeyCursor + 1) % groqKeys.length;
      const remainingMs = Math.max(2500, MAX_TOTAL_MS - (Date.now() - startedAt));

      try {
        const groqResult = await callGroqFallback(activeGroqKey, systemPrompt, userPrompt, remainingMs);
        return res.status(200).json({
          ok: true,
          model: `groq/${groqResult.model}`,
          result: groqResult.parsed,
        });
      } catch (groqErr) {
        lastError = `Groq gagal: ${groqErr?.message || lastError}`;
      }
    }

    return res.status(lastStatus).json({ ok: false, error: lastError });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Terjadi kesalahan pada server /api/gemini.',
    });
  }
}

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

async function callGroqFallback(groqKeys, systemPrompt, userPrompt, deadlineMs) {
  const schemaInstruction = `\n\nWAJIB keluarkan HANYA JSON valid dengan format persis (kelompokkan 2-3 soal berurutan menggunakan kode stimulusGroup yang sama, misalnya G1 lalu G2, dengan stimulusText identik di dalam kelompok yang sama):
{"items":[{"stimulusGroup":"G1","stimulusTitle":"Judul Naskah Stimulus","stimulusText":"Teks naskah stimulus kontekstual 2-3 paragraf yang kaya data dan digunakan bersama untuk 2-3 soal berurutan.","deepLearningPhase":"...","graduateDimension":"...","material":"...","stimulusType":"...","indicator":"...","cognitiveLevel":"L2 - Aplikasi (C3) atau L3 - Penalaran (C4)","questionType":"PG atau PG_KOMPLEKS atau BENAR_SALAH","questionText":"Pokok pertanyaan spesifik butir ini tanpa mengulang naskah stimulus","optionStructureSummary":"...","options":["opsi 1","opsi 2","opsi 3","opsi 4","opsi 5"],"correctPgIndex":0,"correctMultiIndices":[0,1],"correctBsBooleans":[true,false,true,false,true]}]}`;

  const modelsToTry = [
    ...new Set([
      ...(cachedGroqModel ? [cachedGroqModel] : []),
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'openai/gpt-oss-120b',
    ]),
  ];

  let lastGroqErr = 'Tidak ada model Groq yang merespons.';
  const maxKeysToTry = Math.min(groqKeys.length, 3);

  for (let k = 0; k < maxKeysToTry; k++) {
    if (Date.now() > deadlineMs - 1500) break;
    const activeGroqKey = groqKeys[(groqKeyCursor + k) % groqKeys.length];

    for (const modelName of modelsToTry) {
      const remaining = deadlineMs - Date.now();
      if (remaining < 2000) break;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), Math.min(remaining, 7000));

      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeGroqKey}`,
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: modelName,
            temperature: 0.65,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content: `${systemPrompt || 'Anda adalah penyusun soal TKA profesional.'}${schemaInstruction}`,
              },
              { role: 'user', content: userPrompt },
            ],
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          lastGroqErr = data?.error?.message || `Groq HTTP ${res.status}`;
          if (cachedGroqModel === modelName) cachedGroqModel = null;
          if (res.status === 401 || res.status === 429) break; // Ganti ke Groq key berikutnya
          continue;
        }

        const rawText = data?.choices?.[0]?.message?.content || '';
        const parsed = parseJsonSafely(rawText);
        cachedGroqModel = modelName;
        groqKeyCursor = (groqKeyCursor + k + 1) % groqKeys.length;
        return { model: modelName, parsed };
      } catch (err) {
        lastGroqErr = err?.name === 'AbortError' ? `Groq ${modelName} timeout.` : err?.message || lastGroqErr;
      } finally {
        clearTimeout(timeoutId);
      }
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
  const DEADLINE_MS = startedAt + 24000; // Total maksimal 24 detik

  try {
    const { systemPrompt, userPrompt, responseSchema } = body;
    if (!userPrompt) return res.status(400).json({ ok: false, error: 'Prompt tidak boleh kosong.' });

    let geminiError = '';

    if (geminiKeys.length > 0) {
      const models = [
        ...new Set([
          ...(cachedWorkingModel ? [cachedWorkingModel] : []),
          'gemini-2.5-flash',
          'gemini-2.0-flash',
          'gemini-2.5-flash-lite',
        ]),
      ];

      const maxGeminiKeys = Math.min(geminiKeys.length, 3);
      for (let k = 0; k < maxGeminiKeys; k++) {
        if (Date.now() - startedAt > 11000 && groqKeys.length > 0) break;
        const activeKey = geminiKeys[(keyCursor + k) % geminiKeys.length];

        for (const modelName of models) {
          if (Date.now() - startedAt > 11000 && groqKeys.length > 0) break;

          const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(activeKey)}`;
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), groqKeys.length > 0 ? 5500 : 12000);

          try {
            const googleRes = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify(buildPayloadForModel(modelName, systemPrompt, userPrompt, responseSchema, true)),
            });

            const data = await googleRes.json().catch(() => ({}));
            if (!googleRes.ok) {
              geminiError = data?.error?.message || `Gemini HTTP ${googleRes.status}`;
              if (cachedWorkingModel === modelName) cachedWorkingModel = null;
              if (googleRes.status === 400 || googleRes.status === 403 || googleRes.status === 429) break; // Ganti ke Gemini key berikutnya
              continue;
            }

            const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const parsed = parseJsonSafely(rawText);
            cachedWorkingModel = modelName;
            keyCursor = (keyCursor + k + 1) % geminiKeys.length;
            return res.status(200).json({ ok: true, model: modelName, result: parsed });
          } catch (attemptErr) {
            if (cachedWorkingModel === modelName) cachedWorkingModel = null;
            geminiError = attemptErr?.name === 'AbortError' ? `Gemini ${modelName} timeout.` : attemptErr?.message || geminiError;
          } finally {
            clearTimeout(timeoutId);
          }
        }
      }
    }

    if (groqKeys.length > 0 && Date.now() < DEADLINE_MS - 2000) {
      try {
        const groqResult = await callGroqFallback(groqKeys, systemPrompt, userPrompt, DEADLINE_MS);
        return res.status(200).json({
          ok: true,
          model: `groq/${groqResult.model}`,
          result: groqResult.parsed,
        });
      } catch (groqErr) {
        return res.status(502).json({
          ok: false,
          error: `Gemini: ${geminiError || 'gagal'} | Groq: ${groqErr?.message || 'gagal'}`,
        });
      }
    }

    return res.status(502).json({ ok: false, error: geminiError || 'Gagal menghubungi layanan AI.' });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Terjadi kesalahan pada server /api/gemini.',
    });
  }
}

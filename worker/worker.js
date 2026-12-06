// SesNot AI — Cloudflare Worker (Gemini anahtarını gizli tutan ara sunucu)
// Gizli değişken: GEMINI_KEY (Cloudflare panelinde "Secret" olarak eklenir, koda yazılmaz)

const ALLOWED_ORIGINS = [
  "https://borakalkan00.github.io"
];
const MODELS = ["gemini-flash-latest", "gemini-2.5-flash"];
const PER_IP_PER_HOUR = 6;          // bir kişinin saatte en fazla not sayısı
const MAX_TEXT_CHARS = 120000;
const MAX_AUDIO_B64 = 25 * 1024 * 1024; // ~18 MB ses

const hits = new Map(); // basit, isolate başına hız sınırı

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) }
  });
}
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  if (arr.length >= PER_IP_PER_HOUR) { hits.set(ip, arr); return true; }
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return false;
}
function ytId(url) {
  const m = String(url || "").match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function buildPrompt(kind, detail, lang) {
  const L = lang === "en" ? "English" : "Türkçe";
  const D = detail === "concise"
    ? "Kısa tut: 4-6 madde, 2 tekrar sorusu."
    : "Detaylı ol: içeriğin tamamını kapsayan 8-15 madde, 3-5 tekrar sorusu.";
  const what = kind === "text" ? "Aşağıdaki metni oku" : "Bu kaydı baştan sona dikkatle dinle";
  return `${what}. Konuşmayı kelime kelime kopyalama; bir öğrencinin deftere yazacağı gibi ana fikirleri, önemli kavramları, tanımları, örnekleri ve konuşmacının vurguladığı noktaları çıkar. Sadece içerikte gerçekten geçen bilgileri yaz, uydurma. Çıktının tamamı ${L} olsun. ${D}
Her madde "**Kısa Başlık:** açıklama" biçiminde olsun. Kalın yazı için yalnızca **...** kullan, HTML kullanma.
Alanlar: tag (2-4 kelimelik konu/kategori), title (not başlığı), overview (1-2 cümlelik özet), bullets (maddeler), questions (kendini test etme soruları), warning (sık yapılan hata veya dikkat edilmesi gereken tek cümle).`;
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    tag: { type: "STRING" }, title: { type: "STRING" }, overview: { type: "STRING" },
    bullets: { type: "ARRAY", items: { type: "STRING" } },
    questions: { type: "ARRAY", items: { type: "STRING" } },
    warning: { type: "STRING" }
  },
  required: ["tag", "title", "overview", "bullets"]
};

async function callGemini(parts, key, isMedia) {
  let last = null;
  for (const model of MODELS) {
    const gen = { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0.3 };
    if (isMedia) gen.mediaResolution = "MEDIA_RESOLUTION_LOW"; // videoda token (maliyet) düşürür
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: gen })
    });
    if (res.ok) {
      const data = await res.json();
      const cand = data.candidates && data.candidates[0];
      const raw = cand && cand.content && cand.content.parts && cand.content.parts.map((p) => p.text || "").join("");
      if (!raw) return { error: "Gemini boş yanıt verdi. Başka bir video dene.", status: 502 };
      try {
        return { note: JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "")) };
      } catch (e) {
        return { error: "Gemini'nin yanıtı okunamadı. Tekrar dene.", status: 502 };
      }
    }
    let msg = "";
    try { msg = ((await res.json()).error || {}).message || ""; } catch (e) {}
    last = { status: res.status, msg };
    if (res.status === 404) continue;
    break;
  }
  const m = (last.msg || "").toLowerCase();
  if (last.status === 429) return { error: "QUOTA", status: 429 };
  if (last.status >= 500) return { error: "Gemini şu an yoğun. Biraz sonra tekrar dene.", status: 503 };
  if (m.includes("video") || m.includes("youtube") || m.includes("file")) return { error: "Bu video işlenemedi. Herkese açık olduğundan emin ol.", status: 400 };
  if (m.includes("token")) return { error: "Video çok uzun. Daha kısa bir video dene.", status: 400 };
  return { error: "Not çıkarılamadı (" + last.status + ").", status: 502 };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "POST") return json({ ok: true, service: "sesnot" }, 200, origin);
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "İzin verilmeyen kaynak." }, 403, origin);
    if (!env.GEMINI_KEY) return json({ error: "Sunucu ayarı eksik." }, 500, origin);

    const ip = request.headers.get("CF-Connecting-IP") || "x";
    if (rateLimited(ip)) return json({ error: "Saatlik limitine ulaştın. Biraz sonra tekrar dene." }, 429, origin);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "Geçersiz istek." }, 400, origin); }
    const { kind, url, text, audio, mime, detail, lang } = body || {};
    let parts, media = false;

    if (kind === "yt") {
      const id = ytId(url);
      if (!id) return json({ error: "Geçerli bir YouTube linki gir." }, 400, origin);
      parts = [{ fileData: { fileUri: "https://www.youtube.com/watch?v=" + id } }, { text: buildPrompt("video", detail, lang) }];
      media = true;
    } else if (kind === "text") {
      const t = String(text || "").trim();
      if (t.length < 80) return json({ error: "Metin çok kısa." }, 400, origin);
      parts = [{ text: buildPrompt("text", detail, lang) + "\n\nMETİN:\n" + t.slice(0, MAX_TEXT_CHARS) }];
    } else if (kind === "audio") {
      if (!audio || typeof audio !== "string" || audio.length > MAX_AUDIO_B64) return json({ error: "Ses dosyası çok büyük veya bozuk." }, 400, origin);
      const mt = /^audio\/[\w.+-]+$/.test(mime || "") ? mime : "audio/mpeg";
      parts = [{ inlineData: { mimeType: mt, data: audio } }, { text: buildPrompt("audio", detail, lang) }];
      media = true;
    } else {
      return json({ error: "Geçersiz istek." }, 400, origin);
    }

    const out = await callGemini(parts, env.GEMINI_KEY, media);
    if (out.note) return json({ note: out.note }, 200, origin);
    return json({ error: out.error }, out.status || 502, origin);
  }
};

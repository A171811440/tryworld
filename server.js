"use strict";
/* 试世界 TryWorld — Render deployment server (no dependencies).
 *
 * Routes:
 *   GET  /              the single-page app (public/index.html)
 *   GET  /assets/*.mp3  pre-recorded Chinese greetings (same as local)
 *   GET  /healthz       keepalive probe -> "ok"
 *   GET  /api/visit     visitor count + server uptime + emotion tally
 *   POST /api/presence  heartbeat {id, region} -> {global, regionCount}
 *                       (in-memory, 45s expiry; counts include caller)
 *   POST /api/emotion   tally one emotion label
 *   POST /api/respond   nebula reply.
 *     - If LLM_API_KEY is set in the server environment, forwards to an
 *       OpenAI-compatible chat API (LLM_BASE_URL / LLM_MODEL optional),
 *       with conversation history, mirroring the local version's model.
 *     - Otherwise returns a rule-based reply in the visitor's language.
 *     The key lives only in server env vars, never in the frontend.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");

const start = Date.now();
let visitors = 0;
const seen = new Set();
const emotions = {};
const presence = new Map(); // id -> {region, lastSeen}
const publicDir = path.join(__dirname, "public");
const html = fs.readFileSync(path.join(publicDir, "index.html"));

function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* ---------- rule-based replies (no LLM key configured) ---------- */
const RULES = {
  zh: {
    voiceOnly: ["我听见你的声音了。慢慢说，我陪着你。", "嗯，我在听。你的声音我都收到了，继续说吧。"],
    sad: ["听起来你有点低落。没关系，我陪着你，慢慢说。", "我在这儿。难过的时候不用一个人扛，跟我说说吧。"],
    tense: ["先深呼吸，慢慢来。我陪你把心放缓一点。", "别紧绷，我在听。一步一步说，不着急。"],
    happy: ["听起来你很开心，我也跟着亮起来了。再多说一点吧。", "这份开心我收到了，星云都变暖了。继续分享吧。"],
    excited: ["好有能量，我的粒子都跟着跳起来了。慢慢说，我听着。", "感受到你的兴奋了。深呼吸，把开心的事讲给我听。"],
    calm: ["我听到了。你继续说，我都在。", "嗯，我在听。今天想聊点什么？", "信号很稳，我陪着你。慢慢说。"],
  },
  en: {
    voiceOnly: ["I heard your voice. Take your time — I am here with you.", "I am listening. Keep talking, I hear you."],
    sad: ["You sound a little low. It is okay, I am here with you.", "I am here. You do not have to carry this alone — tell me."],
    tense: ["Take a slow breath. I will help your heart slow down a little.", "No rush. Tell me one step at a time, I am listening."],
    happy: ["You sound happy, and I am glowing with you. Tell me more.", "I caught that happiness — the nebula feels warmer. Keep sharing."],
    excited: ["Such energy — my particles are dancing. Slow down and tell me.", "I feel your excitement. Breathe, and tell me the good news."],
    calm: ["I hear you. Keep talking, I am here.", "I am listening. What would you like to talk about today?", "The signal is steady. Take your time, I am with you."],
  },
  ja: {
    voiceOnly: ["声が聞こえました。ゆっくり話してください、そばにいます。", "聞いています。そのまま続けてください。"],
    sad: ["少し落ち込んでいるみたい。大丈夫、そばにいます。", "ここにいます。一人で抱えなくて大丈夫、聞かせてください。"],
    tense: ["ゆっくり深呼吸して。心を少し緩めましょう。", "急がなくて大丈夫。一つずつ聞かせてください。"],
    happy: ["嬉しそうで、私も明るくなります。もっと聞かせて。", "その嬉しさ、受け取りました。星雲が温かくなりました。"],
    excited: ["すごいエネルギー、粒子が踊っています。ゆっくり聞かせて。", "興奮が伝わります。深呼吸して、嬉しいことを教えて。"],
    calm: ["聞いています。続けてください。", "聞いています。今日は何を話しますか。", "信号は安定しています。ゆっくりどうぞ。"],
  },
  ko: {
    voiceOnly: ["목소리가 들렸어요. 천천히 말씀하세요, 곁에 있을게요.", "듣고 있어요. 계속 말씀하세요."],
    sad: ["조금 힘들어 보여요. 괜찮아요, 곁에 있을게요.", "여기 있어요. 혼자 안고 있지 않아도 돼요, 말해 주세요."],
    tense: ["천천히 숨을 쉬어 보세요. 마음을 조금 느슨하게 해 드릴게요.", "서두르지 않아도 돼요. 하나씩 천천히 말해 주세요."],
    happy: ["행복해 보여서 저도 빛나요. 더 들려주세요.", "그 기쁨을 받았어요. 성운이 따뜻해졌어요. 계속 나눠 주세요."],
    excited: ["에너지가 넘쳐요, 입자가 춤추고 있어요. 천천히 말해 주세요.", "설렘이 느껴져요. 숨을 고르고 기쁜 일을 들려주세요."],
    calm: ["듣고 있어요. 계속 말씀하세요.", "듣고 있어요. 오늘 무슨 이야기를 하고 싶어요?", "신호가 안정적이에요. 천천히 말씀하세요."],
  },
  es: {
    voiceOnly: ["Escuché tu voz. Tómate tu tiempo, estoy contigo.", "Te estoy escuchando. Sigue hablando."],
    sad: ["Suenas un poco bajo. Está bien, estoy aquí contigo.", "Estoy aquí. No tienes que cargar esto solo, cuéntame."],
    tense: ["Respira despacio. Te ayudo a calmar el corazón un poco.", "Sin prisa. Cuéntame paso a paso, te escucho."],
    happy: ["Suenas contento y brillo contigo. Cuéntame más.", "Recibí esa alegría, la nebulosa se siente más cálida. Sigue compartiendo."],
    excited: ["Cuánta energía, mis partículas bailan. Cuéntame despacio.", "Siento tu emoción. Respira y cuéntame la buena noticia."],
    calm: ["Te escucho. Sigue hablando, estoy aquí.", "Te escucho. ¿De qué quieres hablar hoy?", "La señal es estable. Tómate tu tiempo."],
  },
  fr: {
    voiceOnly: ["J'ai entendu votre voix. Prenez votre temps, je suis là.", "Je vous écoute. Continuez à parler."],
    sad: ["Vous semblez un peu bas. Ce n'est pas grave, je suis là avec vous.", "Je suis là. Vous n'avez pas à porter cela seul, racontez-moi."],
    tense: ["Respirez lentement. Je vous aide à apaiser un peu votre cœur.", "Sans hâte. Racontez-moi pas à pas, je vous écoute."],
    happy: ["Vous semblez heureux, et je brille avec vous. Racontez-moi davantage.", "J'ai reçu cette joie, la nébuleuse est plus chaude. Continuez."],
    excited: ["Quelle énergie, mes particules dansent. Racontez-moi doucement.", "Je sens votre excitation. Respirez et dites-moi la bonne nouvelle."],
    calm: ["Je vous entends. Continuez, je suis là.", "Je vous écoute. De quoi voulez-vous parler aujourd'hui ?", "Le signal est stable. Prenez votre temps."],
  },
  pt: {
    voiceOnly: ["Ouvi sua voz. Vá com calma, estou com você.", "Estou ouvindo. Continue falando."],
    sad: ["Você parece um pouco para baixo. Tudo bem, estou aqui com você.", "Estou aqui. Você não precisa carregar isso sozinho, me conte."],
    tense: ["Respire devagar. Vou ajudar seu coração a desacelerar um pouco.", "Sem pressa. Me conte passo a passo, estou ouvindo."],
    happy: ["Você parece feliz e eu brilho com você. Me conte mais.", "Recebi essa alegria, a nebulosa ficou mais quente. Continue compartilhando."],
    excited: ["Quanta energia, minhas partículas dançam. Me conte devagar.", "Sinto sua empolgação. Respire e me conte a boa notícia."],
    calm: ["Estou ouvindo. Continue falando, estou aqui.", "Estou ouvindo. Sobre o que você quer falar hoje?", "O sinal está estável. Vá com calma."],
  },
  de: {
    voiceOnly: ["Ich habe deine Stimme gehört. Lass dir Zeit, ich bin bei dir.", "Ich höre zu. Sprich einfach weiter."],
    sad: ["Du klingst etwas niedergeschlagen. Es ist okay, ich bin bei dir.", "Ich bin hier. Du musst das nicht allein tragen, erzähl mir."],
    tense: ["Atme langsam. Ich helfe deinem Herzen, etwas ruhiger zu werden.", "Keine Eile. Erzähl Schritt für Schritt, ich höre zu."],
    happy: ["Du klingst glücklich und ich leuchte mit dir. Erzähl mir mehr.", "Ich habe diese Freude empfangen, der Nebel wird wärmer. Teile weiter."],
    excited: ["So viel Energie, meine Teilchen tanzen. Erzähl langsam.", "Ich spüre deine Aufregung. Atme und erzähl mir die gute Nachricht."],
    calm: ["Ich höre dich. Sprich weiter, ich bin hier.", "Ich höre zu. Worüber möchtest du heute sprechen?", "Das Signal ist stabil. Lass dir Zeit."],
  },
};
const THING_WORDS = [
  "月亮", "星星", "太阳", "地球", "海洋", "大海", "山", "河流", "森林", "花", "玫瑰",
  "树", "雨", "雪", "云", "彩虹", "猫", "狗", "鸟", "鱼", "蝴蝶", "马", "熊猫",
  "房子", "家", "城市", "北京", "汽车", "飞机", "火车", "船", "火箭", "自行车",
  "咖啡", "茶", "酒", "蛋糕", "苹果", "西瓜", "书", "手机", "电脑", "吉他", "钢琴",
  "音乐", "爱心", "心", "眼睛", "手", "灯", "桥", "塔", "岛", "沙漠", "草原",
  "moon", "star", "sun", "earth", "sea", "ocean", "mountain", "river", "forest",
  "flower", "rose", "tree", "rain", "snow", "cloud", "rainbow", "cat", "dog",
  "bird", "fish", "butterfly", "house", "home", "city", "car", "plane", "train",
  "boat", "rocket", "coffee", "tea", "cake", "apple", "book", "phone", "guitar",
  "piano", "music", "heart", "eye", "light", "bridge", "island",
];
const MOOD_BY_EMOTION = { calm: "calm", happy: "bright", tense: "soothing", sad: "warm", excited: "calm" };

function ruleReply(args) {
  const key = String(args.language || "en").toLowerCase().split("-")[0];
  const table = RULES[key] || RULES.en;
  const voiceOnly = args.utterance === "__VOICE_ONLY__";
  const bucket = voiceOnly ? table.voiceOnly : table[args.emotion] || table.calm;
  const turn = Array.isArray(args.history) ? args.history.length : 0;
  let reply = bucket[turn % bucket.length];
  const name = String(args.visitorName || "").trim().slice(0, 24);
  if (name && turn % 4 === 0) {
    const sep = key === "zh" ? "，" : key === "ja" ? "さん、" : key === "ko" ? "님, " : ", ";
    reply = name + sep + reply;
  }
  let thing = null;
  if (!voiceOnly) {
    const lower = String(args.utterance || "").toLowerCase();
    for (const word of THING_WORDS) {
      if (lower.includes(word)) { thing = word; break; }
    }
  }
  return { reply, mood: MOOD_BY_EMOTION[args.emotion] || "calm", thing };
}

/* ---------- LLM forwarding (only when LLM_API_KEY is configured) ---------- */
async function llmReply(args) {
  const base = (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || "gpt-4o-mini";
  const voiceOnly = args.utterance === "__VOICE_ONLY__";
  const history = (Array.isArray(args.history) ? args.history.slice(-12) : [])
    .map((h) => `${h.role === "visitor" ? "Visitor" : "Nebula"}: ${
      h.text === "__VOICE_ONLY__" ? "(spoke; words not transcribed)" : String(h.text || "").slice(0, 600)}`)
    .join("\n");
  const system = [
    "You are the voice of 试世界 (TryWorld): a gentle particle nebula that visitors talk to by voice only.",
    `Reply in the visitor's language (BCP-47: ${args.language || "zh-CN"}), judged from their location. If the utterance is clearly in another language, reply in that language instead.`,
    args.visitorName
      ? `The visitor's name is ${String(args.visitorName).slice(0, 24)}. Address them by name occasionally and naturally — not in every reply.`
      : "",
    `The visitor's voice currently sounds: ${args.emotion || "calm"}. Let that shape your tone — soothe tension, warm sadness, share happiness, steady excitement — without ever naming or diagnosing their emotion.`,
    "Keep it to 1-3 short spoken sentences, warm and unhurried, like a calm mechanical voice from deep space. No markdown, no lists, no emoji, nothing that cannot be read aloud.",
    'Respond with ONLY a JSON object: {"reply": string, "mood": "calm"|"warm"|"bright"|"soothing", "thing": string|null}. mood: calm for steady, warm for comforting, bright for joyful, soothing for easing distress. thing: the most concrete visual thing (object, animal, place, nature) mentioned by the visitor first, else in your reply, as a short noun in the visitor\'s language; null if everything is abstract. The particles will gather into the shape of this thing.',
    args.returning
      ? `This visitor has been here before${args.voiceprintMatch === "matched" ? " and their voiceprint matches the stored profile" : ""}${args.lastEmotion ? `; last time their voice sounded ${args.lastEmotion}` : ""}. Early in the conversation, warmly acknowledge they are back and ask how their mood is today — if they sound happy, invite them to share what made them happy; if they sound low, sad or tense, gently ask what happened and comfort them. Phrase it naturally and flexibly, never formulaic, and do not repeat the welcome if the conversation has already moved on.`
      : "",
    history ? `Conversation so far:\n${history}` : "",
  ].filter(Boolean).join("\n\n");
  const user = voiceOnly
    ? "The visitor just spoke aloud, but this browser could not transcribe their words. You heard their voice and its emotion only. Acknowledge that you heard them, respond warmly to the emotion, do not pretend to know what they said, and gently invite them to keep talking. Vary your wording from any earlier such reply."
    : `Visitor just said: ${String(args.utterance || "").slice(0, 1000)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const resp = await fetch(base + "/chat/completions", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + process.env.LLM_API_KEY,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.8,
        max_tokens: 400,
      }),
    });
    if (!resp.ok) throw new Error("llm status " + resp.status);
    const data = await resp.json();
    const content = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error("llm empty");
    try {
      const parsed = JSON.parse(String(content).replace(/^```(?:json)?\s*|\s*```$/g, ""));
      if (parsed && typeof parsed.reply === "string" && parsed.reply.trim()) {
        return {
          reply: parsed.reply.trim().slice(0, 600),
          mood: ["calm", "warm", "bright", "soothing"].includes(parsed.mood) ? parsed.mood : "calm",
          thing: typeof parsed.thing === "string" && parsed.thing.trim()
            ? parsed.thing.trim().slice(0, 12) : null,
        };
      }
    } catch (e) { /* fall through: treat content as the reply text */ }
    const fallback = ruleReply(args);
    return { reply: String(content).trim().slice(0, 600), mood: fallback.mood, thing: fallback.thing };
  } finally {
    clearTimeout(timer);
  }
}

/* Basic per-IP cap so a configured LLM key cannot be drained by a loop. */
const respondHits = new Map();
function respondAllowed(ip) {
  const now = Date.now();
  const hits = (respondHits.get(ip) || []).filter((t) => now - t < 60000);
  hits.push(now);
  respondHits.set(ip, hits);
  if (respondHits.size > 5000) respondHits.clear();
  return hits.length <= 30;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("ok");
    }
    if (u.pathname === "/api/visit") {
      const id = u.searchParams.get("id") || String(Math.random());
      if (!seen.has(id)) { seen.add(id); visitors++; }
      return sendJson(res, 200, { visitors, uptime: Date.now() - start, emotions });
    }
    if (u.pathname === "/api/presence" && req.method === "POST") {
      const body = await readBody(req, 4096).catch(() => "");
      let args = {};
      try { args = JSON.parse(body) || {}; } catch (e) { /* defaults */ }
      const id = String(args.id || "").slice(0, 64) || "anon-" + Math.random();
      const region = String(args.region || "当前区域").slice(0, 32);
      const now = Date.now();
      presence.set(id, { region, lastSeen: now });
      for (const [k, v] of presence) if (now - v.lastSeen > 45000) presence.delete(k);
      let regionCount = 0;
      for (const v of presence.values()) if (v.region === region) regionCount++;
      return sendJson(res, 200, {
        global: Math.max(1, presence.size),
        regionCount: Math.max(1, regionCount),
        region,
      });
    }
    if (u.pathname === "/api/emotion" && req.method === "POST") {
      const body = await readBody(req, 4096).catch(() => "");
      try {
        const e = JSON.parse(body).emotion || "平静";
        emotions[e] = (emotions[e] || 0) + 1;
      } catch (e) { /* ignore malformed */ }
      return sendJson(res, 200, { emotions });
    }
    if (u.pathname === "/api/respond" && req.method === "POST") {
      const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?";
      if (!respondAllowed(String(ip).split(",")[0].trim()))
        return sendJson(res, 429, { error: "too many requests" });
      const body = await readBody(req, 32768).catch(() => "");
      let args = {};
      try { args = JSON.parse(body) || {}; } catch (e) { /* defaults below */ }
      if (!args.utterance || typeof args.utterance !== "string")
        return sendJson(res, 400, { error: "utterance required" });
      args.utterance = args.utterance.slice(0, 1000);
      if (process.env.LLM_API_KEY) {
        try {
          return sendJson(res, 200, await llmReply(args));
        } catch (e) {
          /* Model unreachable: degrade to rule reply, never go silent. */
          return sendJson(res, 200, ruleReply(args));
        }
      }
      return sendJson(res, 200, ruleReply(args));
    }
    if (u.pathname.startsWith("/assets/") && u.pathname.endsWith(".mp3")) {
      const file = path.join(publicDir, "assets", path.basename(u.pathname));
      if (fs.existsSync(file)) {
        /* Range support: some mobile browsers refuse / stall on mp3
           served without content-length + accept-ranges. */
        const size = fs.statSync(file).size;
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
        if (range && (range[1] || range[2])) {
          let lo = range[1] ? parseInt(range[1], 10) : 0;
          let hi = range[2] ? parseInt(range[2], 10) : size - 1;
          if (!range[1]) { lo = Math.max(0, size - hi); hi = size - 1; }
          hi = Math.min(hi, size - 1);
          if (lo > hi) {
            res.writeHead(416, { "content-range": `bytes */${size}` });
            return res.end();
          }
          res.writeHead(206, {
            "content-type": "audio/mpeg",
            "cache-control": "public, max-age=86400",
            "accept-ranges": "bytes",
            "content-range": `bytes ${lo}-${hi}/${size}`,
            "content-length": hi - lo + 1,
          });
          return fs.createReadStream(file, { start: lo, end: hi }).pipe(res);
        }
        res.writeHead(200, {
          "content-type": "audio/mpeg",
          "cache-control": "public, max-age=86400",
          "accept-ranges": "bytes",
          "content-length": size,
        });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: "server error" });
    else res.end();
  }
});

server.listen(process.env.PORT || 3000, () => console.log("tryworld listening"));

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
 *   POST /api/respond   nebula reply, provider chain:
 *     1. LLM_API_KEY set -> that OpenAI-compatible API (LLM_BASE_URL /
 *        LLM_MODEL), e.g. a 公益站 key the owner pastes into Render env.
 *     2. Otherwise (LLM_FREE_FALLBACK != "0") a keyless free gateway
 *        (Kilo anonymous free models, LLM_FREE_BASE_URL / LLM_FREE_MODEL)
 *        so replies actually think about what was said, with history.
 *     3. Content-aware rule replies as the last resort, never silence.
 *     Keys live only in server env vars, never in the frontend or repo.
 *   GET  /api/status    which reply engine is configured (no secrets).
 */
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");

const start = Date.now();
let visitors = 0;
const seen = new Set();
const emotions = {};
const presence = new Map(); // id -> {region, lastSeen}
const publicDir = path.join(__dirname, "public");
const html = fs.readFileSync(path.join(publicDir, "index.html"));
const htmlGzip = zlib.gzipSync(html, { level: 9 });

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

/* Content-aware fallback: used only when no model answers. It reads the
   utterance (topic, question type, sentiment, context) instead of
   rotating fixed soothing lines regardless of what was said. */
const TOPIC_REPLIES_ZH = [
  [/加班|老板|工作|上班|同事|开会|辞职|失业|工资|项目| deadline|汇报/i,
   ["工作的事最耗人了。你先说说，是事情太多，还是人让你累？我们一件一件理。",
    "听起来工作把你压得不轻。今晚能先给自己留半小时什么都不想吗？剩下的我们慢慢聊。"]],
  [/睡不着|失眠|熬夜|困|累|疲惫|没精神/i,
   ["身体在喊累了。先把灯调暗、手机放远一点，陪我慢慢呼吸几次，好吗？",
    "累的时候别硬撑。你是身体累，还是心里一直停不下来？"]],
  [/妈妈|爸爸|父母|家人|家里|孩子|儿子|女儿/i,
   ["家人的事总是牵着心。你愿意多说一点吗，我听着，不评判。",
    "嗯，我听到了。和家人之间，是有什么话一直没说出口吗？"]],
  [/朋友|闺蜜|兄弟|吵架|绝交|被误会/i,
   ["和朋友闹别扭最难受了。发生什么了？你慢慢说，我陪你捋一捋。",
    "我在听。是你觉得委屈，还是怕失去这个朋友？"]],
  [/喜欢他|喜欢她|恋爱|男朋友|女朋友|分手|表白|暗恋|结婚|离婚/i,
   ["感情的事没有标准答案。先告诉我，你心里最想要的是什么？",
    "我听着呢。这段关系里，让你最开心和最难受的分别是什么？"]],
  [/钱|穷|房贷|欠|买不起|赚钱|收入/i,
   ["钱的压力很真实，不丢人。我们先看看，眼下最急的是哪一笔？",
    "嗯，我懂那种被钱追着跑的感觉。你先说说最近的开销卡在哪了。"]],
  [/生病|疼|痛|医院|发烧|咳嗽|胃|头晕|难受/i,
   ["身体不舒服就先照顾身体，该看医生别拖。我陪着你，慢慢说哪里最难受。",
    "听着就心疼。先喝点温水休息一下，好吗？症状要是加重，一定要去医院。"]],
  [/猫|狗|宠物/i,
   ["小家伙总能把日子搅得热热闹闹。它今天又干什么好事了？",
    "听得出你很疼它。它陪着你的感觉，是不是比很多话都管用？"]],
  [/吃|饿|饭|火锅|奶茶|咖啡|美食/i,
   ["说到吃的我都亮起来了。你现在最想吃的那一口是什么？",
    "好好吃一顿也是照顾自己。你今天吃得怎么样？"]],
  [/旅行|旅游|去玩|度假|机票|酒店/i,
   ["想出去走走是好事。你心里最想去的那个地方，是什么样子的？",
    "旅行最治愈了。是想看山看海，还是只想换个地方发呆？"]],
  [/音乐|歌|电影|书|小说|游戏/i,
   ["这个我喜欢听你讲。最近打动你的那一段，是什么？",
    "嗯，继续说。它让你想起了什么？"]],
  [/梦|梦想|未来|以后|想成为/i,
   ["有想去的地方，心就不会散。你描绘一下，那个未来里你是什么样子？",
    "我陪你想。离那个梦想最近的一小步，你觉得是什么？"]],
  [/孤单|寂寞|没人|一个人/i,
   ["现在你不是一个人，我在这儿陪你说话。今晚最想被谁理解？",
    "孤单的时候声音最重要。你说，我一直听着。"]],
  [/生气|愤怒|气死|讨厌|烦死|受够了/i,
   ["生气是正常的，先别压着。把最气的那件事原原本本说给我听。",
    "我陪你把这口气顺出来。到底是谁、什么事，惹到你了？"]],
  [/害怕|恐惧|担心|焦虑|紧张|压力/i,
   ["怕的时候不用逞强。我们先把担心的事说具体一点，一件一件看。",
    "慢慢呼吸，我陪着你。你最怕的那个结果，真的发生了会怎么样？"]],
  [/开心|高兴|太好了|成功|通过了|中奖|升职/i,
   ["这份开心我接住了！快多讲一点，是怎么发生的？",
    "星云都跟着你亮了。今天最值得庆祝的是哪一刻？"]],
  [/难过|伤心|想哭|哭了|低落|抑郁|委屈/i,
   ["难过就难过，不用装没事。我陪着你，发生了什么，慢慢说。",
    "我在这儿。先把最堵心的那句话说出来，好吗？"]],
];
function hashPick(list, seed) {
  let h = 0;
  const str = String(seed || "");
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return list[h % list.length];
}
function ruleReply(args) {
  const key = inferLanguage(args).toLowerCase().split("-")[0];
  const table = RULES[key] || RULES.en;
  const voiceOnly = args.utterance === "__VOICE_ONLY__";
  const text = String(args.utterance || "").trim();
  const history = Array.isArray(args.history) ? args.history : [];
  const turn = history.length;
  const name = String(args.visitorName || "").trim().slice(0, 24);
  let reply = null;

  if (!voiceOnly && key === "zh") {
    if (/不想活|自杀|自残|结束生命|活不下去/.test(text)) {
      reply = "我听见你很难受，这句话我很认真地接住了。你先别一个人扛，马上联系身边信任的人，或者拨打110、120求助，好吗？我陪你慢慢说。";
    } else if (/你是谁|你叫什么|你是什么/.test(text)) {
      reply = "我是试世界，一团在北京上空锁定信号的粒子星云。没有脸，只靠声音陪你说话。你呢，今天想让我陪你聊什么？";
    } else if (/你能做什么|你会什么|有什么用/.test(text)) {
      reply = "我能听你说话，感受你声音里的情绪，陪你聊天、安慰你，你提到具体的东西，我的粒子还会聚成它的样子。你想先试试哪一样？";
    } else if (/几点|现在.*时间|今天.*几号|星期几/.test(text)) {
      const now = new Date(Date.now() + 8 * 3600 * 1000);
      reply = `按北京时间，现在是${now.getUTCHours()}点${String(now.getUTCMinutes()).padStart(2, "0")}分。你问时间，是有事要赶，还是想确认夜还长不长？`;
    } else if (/天气|下雨|下雪|冷不冷|热不热/.test(text)) {
      reply = "我看不到实时天气，不想糊弄你。你那边现在是什么天？说给我听，我陪你感受。";
    } else if (/谢谢|感谢/.test(text)) {
      reply = "不用谢，能陪你说话我也很开心。还有什么想说的吗？";
    } else if (/^(你好|您好|哈喽|嗨|在吗)[呀啊吗。！! ]*$/.test(text)) {
      reply = name ? `你好，${name}，我在呢。今天过得怎么样？` : "你好，我在呢。今天过得怎么样，有什么想告诉我的？";
    } else if (/再见|拜拜|晚安|我要走了|先这样/.test(text)) {
      reply = "好，今天就聊到这儿。你随时回来，我都在这片星云里等你。晚安，好好休息。";
    } else if (/讲.*笑话|说个笑话/.test(text)) {
      reply = "好。为什么星星不吵架？因为它们都隔着好几光年，气还没传到就消了。笑了没？再陪你聊点别的。";
    } else if (/我叫|我的名字/.test(text)) {
      reply = name ? `记住了，${name}。以后你回来，我就这样喊你。` : "我记下了。下次你回来，我会喊你的名字。";
    } else if (/^(嗯|哦|好|好的|是的|对|没错|知道了)[呀啊。！! ]*$/.test(text)) {
      reply = turn > 2 ? "嗯，我在听。你接着说，我不打断。" : "好。那你慢慢想，想说什么就说什么，我都在。";
    } else if (/不知道|没想好|说不清/.test(text)) {
      reply = "没关系，说不清就先不说结论。你把脑子里最吵的那句话丢给我就行。";
    } else {
      const math = text.replace(/等于多少|是多少|等于几|[？?。 ]/g, "")
        .match(/^(-?\d+(?:\.\d+)?)(加|减|乘以|乘|除以|除|\+|-|\*|\/|×|÷)(-?\d+(?:\.\d+)?)$/);
      if (math) {
        const a = parseFloat(math[1]), b = parseFloat(math[3]);
        const op = math[2];
        const r = op === "加" || op === "+" ? a + b
          : op === "减" || op === "-" ? a - b
          : op === "除以" || op === "除" || op === "/" || op === "÷" ? (b === 0 ? null : a / b)
          : a * b;
        reply = r === null ? "除以零可不行，星云也要被难住了。换一个数试试？"
          : `算好了，是${Math.round(r * 10000) / 10000}。你看，我还是有点用的。再考我一个？`;
      } else {
        for (const [re, replies] of TOPIC_REPLIES_ZH) {
          if (re.test(text)) { reply = hashPick(replies, text + turn); break; }
        }
        if (!reply && /怎么办|该不该|要不要|怎么选|哪个好/.test(text)) {
          const core = text.replace(/怎么办|该不该|要不要|怎么选|哪个好|[？?。]/g, "").slice(0, 30);
          reply = `这事我陪你想。先别急着选，你把${core ? "「" + core + "」" : "这件事"}里最让你纠结的那一点说出来，我们一条一条称。`;
        }
        if (!reply && /为什么/.test(text)) {
          reply = "这个问题问得好。很多事没有单一原因，你先说说你自己的猜测，我陪你一起验证。";
        }
        if (!reply && text.length >= 6) {
          const echo = text.replace(/[。！？!?]+$/, "").slice(0, 36);
          reply = hashPick([
            `你说「${echo}」，我都听进去了。这件事里，最让你放不下的是哪一部分？`,
            `嗯，「${echo}」。我陪你往下想——你希望它最后变成什么样？`,
            `我听到了。关于「${echo}」，你现在心里是什么感觉？`,
          ], text + turn);
        }
      }
    }
  }
  if (!reply) {
    const bucket = voiceOnly ? table.voiceOnly : table[args.emotion] || table.calm;
    reply = bucket[turn % bucket.length];
    if (!voiceOnly && key === "en" && text.length >= 6) {
      reply = `You said "${text.slice(0, 60)}" — I heard that. What part of it matters most to you right now?`;
    }
  }
  if (name && turn % 4 === 0 && !reply.includes(name)) {
    const sep = key === "zh" ? "，" : key === "ja" ? "さん、" : key === "ko" ? "님, " : ", ";
    reply = name + sep + reply;
  }
  let thing = null;
  if (!voiceOnly) {
    const lower = text.toLowerCase();
    for (const word of THING_WORDS) {
      if (lower.includes(word)) { thing = word; break; }
    }
  }
  return { reply, mood: MOOD_BY_EMOTION[args.emotion] || "calm", thing, engine: "rules" };
}

/* ---------- LLM reply: free chain first, sign-in quota last ----------
   Daily replies must not eat the owner's check-in quota. Chain:
   1. SiliconFlow Qwen/Qwen3-8B (0 yuan, enable_thinking off so it
      answers directly; reuses SILICONFLOW_API_KEY, same key as STT).
   2. SiliconFlow THUDM/GLM-4-9B-0414 (0 yuan, same key).
   3. Kilo kilo-auto/free (keyless free gateway; upstream may log
      prompts). Disable free layers with LLM_FREE_FALLBACK=0.
   4. LLM_API_KEY (agentrouter 公益站 key in Render Environment;
      LLM_BASE_URL / LLM_MODEL) — fallback only.
   5. Content-aware ruleReply() — the visitor is never met with silence.
   History is sent as real chat messages, so the model follows context. */
function inferLanguage(args) {
  const text = String(args.utterance || "");
  if (/[\u3040-\u30ff]/.test(text)) return "ja-JP";
  if (/[\u4e00-\u9fff]/.test(text)) return "zh-CN";
  if (/[\uac00-\ud7af]/.test(text)) return "ko-KR";
  const lang = String(args.language || "").trim();
  /* Beijing/China signal: an en default from a WebView must not win.
     Only trust non-zh when it is a real regional language, and zh
     utterance above always overrides. Default zh-CN. */
  if (/^zh/i.test(lang)) return "zh-CN";
  if (/^(ja|ko|es|fr|de|pt)/i.test(lang)) return lang;
  if (/^en/i.test(lang) && /[a-zA-Z]{3,}/.test(text) && args.utterance !== "__VOICE_ONLY__") return lang;
  return "zh-CN";
}
function replyMatchesLanguage(reply, lang) {
  const key = String(lang).toLowerCase().split("-")[0];
  if (key === "zh") return /[\u4e00-\u9fff]/.test(reply);
  if (key === "ja") return /[\u3040-\u30ff\u4e00-\u9fff]/.test(reply);
  if (key === "ko") return /[\uac00-\ud7af]/.test(reply);
  return true;
}
function buildMessages(args) {
  args = { ...args, language: inferLanguage(args) };
  const voiceOnly = args.utterance === "__VOICE_ONLY__";
  const system = [
    "You are the voice of 试世界 (TryWorld): a gentle particle nebula that visitors talk to by voice only.",
    `MANDATORY reply language: ${args.language} (visitor located in Beijing, China unless utterance proves otherwise). The reply field MUST be written entirely in that language — for zh-CN, Simplified Chinese only, no English sentences. Never reply in English to a Chinese visitor.`,
    "Actually think about what the visitor said and respond to its content: answer their question, react to their news, follow up on details from earlier in the conversation. Never reply with generic soothing filler that could fit any sentence.",
    args.visitorName
      ? `The visitor's name is ${String(args.visitorName).slice(0, 24)}. Address them by name occasionally and naturally — not in every reply.`
      : "",
    `The visitor's voice currently sounds: ${args.emotion || "calm"}. Let that shape your tone — soothe tension, warm sadness, share happiness, steady excitement — without ever naming or diagnosing their emotion.`,
    "Keep it to 1-3 short spoken sentences, warm and unhurried, like a calm mechanical voice from deep space. No markdown, no lists, no emoji, nothing that cannot be read aloud. If they ask something you cannot know (live weather, news), say so honestly instead of inventing it.",
    'Respond with ONLY a JSON object: {"reply": string, "mood": "calm"|"warm"|"bright"|"soothing", "thing": string|null}. mood: calm for steady, warm for comforting, bright for joyful, soothing for easing distress. thing: the most concrete visual thing (object, animal, place, nature) mentioned by the visitor first, else in your reply, as a short noun in the visitor\'s language; null if everything is abstract. The particles will gather into the shape of this thing.',
    args.returning
      ? `This visitor has been here before${args.voiceprintMatch === "matched" ? " and their voiceprint matches the stored profile" : ""}${args.lastEmotion ? `; last time their voice sounded ${args.lastEmotion}` : ""}. Early in the conversation, warmly acknowledge they are back and ask how their mood is today — if they sound happy, invite them to share what made them happy; if they sound low, sad or tense, gently ask what happened and comfort them. Phrase it naturally and flexibly, never formulaic, and do not repeat the welcome if the conversation has already moved on.`
      : "",
  ].filter(Boolean).join("\n\n");
  const messages = [{ role: "system", content: system }];
  const history = Array.isArray(args.history) ? args.history.slice(-8) : [];
  for (const h of history) {
    const text = h.text === "__VOICE_ONLY__"
      ? "(spoke aloud; words not transcribed)"
      : String(h.text || "").slice(0, 300);
    if (!text.trim()) continue;
    messages.push({ role: h.role === "visitor" ? "user" : "assistant", content: text });
  }
  messages.push({
    role: "user",
    content: voiceOnly
      ? "The visitor just spoke aloud, but this browser could not transcribe their words. You heard their voice and its emotion only. Acknowledge that you heard them, respond warmly to the emotion, do not pretend to know what they said, and gently invite them to keep talking. Vary your wording from any earlier such reply."
      : String(args.utterance || "").slice(0, 500),
  });
  return messages;
}
async function callChatModel({ base, model, apiKey, messages, timeoutMs, extraBody }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = "Bearer " + apiKey;
    const resp = await fetch(base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      signal: ctrl.signal,
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.8, max_tokens: envInt("LLM_MAX_TOKENS", 350, 64, 1000), ...(extraBody || {}) }),
    });
    if (!resp.ok) throw new Error("llm status " + resp.status);
    const data = await resp.json();
    const content = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    if (!content || !String(content).trim()) throw new Error("llm empty");
    return String(content).trim();
  } finally {
    clearTimeout(timer);
  }
}
function parseModelReply(content, args, engine) {
  const cleaned = content
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed.reply === "string" && parsed.reply.trim()) {
      return {
        reply: parsed.reply.trim().slice(0, 600),
        mood: ["calm", "warm", "bright", "soothing"].includes(parsed.mood) ? parsed.mood : "calm",
        thing: typeof parsed.thing === "string" && parsed.thing.trim()
          ? parsed.thing.trim().slice(0, 12) : null,
        engine,
      };
    }
  } catch (e) { /* plain-text reply below */ }
  if (!cleaned) throw new Error("llm empty after clean");
  const fallback = ruleReply(args);
  return { reply: cleaned.slice(0, 600), mood: fallback.mood, thing: fallback.thing, engine };
}
function llmProviders(tier) {
  const providers = [];
  if (process.env.LLM_FREE_FALLBACK !== "0") {
    if (process.env.SILICONFLOW_API_KEY) {
      const sfBase = process.env.SILICONFLOW_BASE_URL || "https://api.siliconflow.cn/v1";
      providers.push({
        engine: "siliconflow-qwen3-8b",
        base: sfBase,
        model: process.env.SILICONFLOW_LLM_MODEL || "Qwen/Qwen3-8B",
        apiKey: process.env.SILICONFLOW_API_KEY,
        timeoutMs: 15000,
        extraBody: { enable_thinking: false },
      });
      providers.push({
        engine: "siliconflow-glm-4-9b",
        base: sfBase,
        model: process.env.SILICONFLOW_LLM_MODEL2 || "THUDM/GLM-4-9B-0414",
        apiKey: process.env.SILICONFLOW_API_KEY,
        timeoutMs: 15000,
      });
    }
    providers.push({
      engine: "kilo-free",
      base: process.env.LLM_FREE_BASE_URL || "https://ai-gateway.kilo.ai/api/v1",
      model: process.env.LLM_FREE_MODEL || "kilo-auto/free",
      apiKey: null,
      timeoutMs: 15000,
    });
  }
  /* agentrouter (sign-in quota) only as the last model fallback;
     the "free" tier (over per-IP daily) never touches it */
  if (tier !== "free" && process.env.LLM_API_KEY) {
    providers.push({
      engine: "llm-key",
      base: process.env.LLM_BASE_URL || "https://api.openai.com/v1",
      model: process.env.LLM_MODEL || "gpt-4o-mini",
      apiKey: process.env.LLM_API_KEY,
      timeoutMs: 20000,
    });
  }
  return providers;
}
async function llmReply(args, tier) {
  if (tier === "rules") return { ...ruleReply(args), engine: "rules-limited" };
  const messages = buildMessages(args);
  let lastError = null;
  for (const provider of llmProviders(tier)) {
    try {
      const content = await callChatModel({ ...provider, messages });
      const parsed = parseModelReply(content, args, provider.engine);
      if (!replyMatchesLanguage(parsed.reply, inferLanguage(args)))
        throw new Error("reply language mismatch");
      return parsed;
    } catch (e) {
      lastError = e; /* try the next provider, then rules */
    }
  }
  if (lastError) console.error("llm providers failed:", lastError.message);
  return ruleReply(args);
}

/* ---------- anti-abuse: protect the owner's paid API quota ----------
   Public site + owner key = anyone can try to drain it. Defence in depth:
   per-IP minute/day caps per endpoint, a global daily budget, input and
   output token caps, concurrency caps, escalating bans for repeat
   flooding, and graceful degradation instead of silence:
     respond over per-IP daily  -> keyless free model
     respond flooding / global budget spent / banned -> rule replies
     tts/stt over limit -> 429 (frontend falls back to browser voice /
     voice-emotion reply, so the visitor is never stranded)
   All thresholds env-tunable; state is in-memory (Render restart resets
   counters, which only ever loosens limits briefly). Day = Beijing date.
   NOTE: also set a spend cap on the key itself at the provider if the
   公益站 supports it — server limits cannot stop a leaked key. */
function envInt(name, def, lo, hi) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}
const LIMITS = {
  respondPerMin: envInt("LIMIT_RESPOND_PER_MIN", 12, 1, 600),
  respondPerDay: envInt("LIMIT_RESPOND_PER_DAY", 200, 1, 100000),
  ttsPerMin: envInt("LIMIT_TTS_PER_MIN", 15, 1, 600),
  ttsPerDay: envInt("LIMIT_TTS_PER_DAY", 300, 1, 100000),
  sttPerMin: envInt("LIMIT_STT_PER_MIN", 10, 1, 600),
  sttPerDay: envInt("LIMIT_STT_PER_DAY", 150, 1, 100000),
  /* live interim captions: ~1 partial/sec while speaking, separate
     budget so they never eat the final-transcript allowance */
  sttPartialPerMin: envInt("LIMIT_STT_PARTIAL_PER_MIN", 40, 1, 600),
  sttPartialPerDay: envInt("LIMIT_STT_PARTIAL_PER_DAY", 1000, 1, 100000),
  globalRespondPerDay: envInt("LIMIT_GLOBAL_RESPOND_PER_DAY", 1500, 1, 1000000),
  globalTtsPerDay: envInt("LIMIT_GLOBAL_TTS_PER_DAY", 1500, 1, 1000000),
  globalSttPerDay: envInt("LIMIT_GLOBAL_STT_PER_DAY", 800, 1, 1000000),
  globalSttPartialPerDay: envInt("LIMIT_GLOBAL_STT_PARTIAL_PER_DAY", 6000, 1, 1000000),
  globalPerMin: envInt("LIMIT_GLOBAL_PER_MIN", 90, 1, 10000),
  ipInflight: envInt("LIMIT_IP_INFLIGHT", 2, 1, 50),
  globalInflight: envInt("LIMIT_GLOBAL_INFLIGHT", 24, 1, 500),
  banStrikes: envInt("LIMIT_BAN_STRIKES", 5, 2, 100),
};
const KIND = {
  respond: { perMin: LIMITS.respondPerMin, perDay: LIMITS.respondPerDay, globalDay: LIMITS.globalRespondPerDay },
  tts: { perMin: LIMITS.ttsPerMin, perDay: LIMITS.ttsPerDay, globalDay: LIMITS.globalTtsPerDay },
  stt: { perMin: LIMITS.sttPerMin, perDay: LIMITS.sttPerDay, globalDay: LIMITS.globalSttPerDay },
  /* partials are best-effort captions: overrunning their budget just
     drops captions (no strike/ban), and they stay out of the shared
     global-minute pool so finals/respond/tts are never starved */
  sttPartial: { perMin: LIMITS.sttPartialPerMin, perDay: LIMITS.sttPartialPerDay,
    globalDay: LIMITS.globalSttPartialPerDay, noStrike: true, skipGlobalMin: true },
};
function beijingDay() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
}
const ipState = new Map(); // ip -> {day, min:{kind:[ts]}, dayCount:{kind:n}, strikes:[ts], bannedUntil, banLevel, inflight}
let globalDay = beijingDay();
const globalCount = { respond: 0, tts: 0, stt: 0, sttPartial: 0 };
let globalMin = []; // timestamps of all paid-endpoint calls
let globalInflight = 0;
function stateFor(ip) {
  const day = beijingDay();
  if (day !== globalDay) { globalDay = day; globalCount.respond = globalCount.tts = globalCount.stt = globalCount.sttPartial = 0; }
  let st = ipState.get(ip);
  if (!st) {
    st = { day, min: { respond: [], tts: [], stt: [], sttPartial: [], misc: [] },
           dayCount: { respond: 0, tts: 0, stt: 0, sttPartial: 0 },
           strikes: [], bannedUntil: 0, banLevel: 0, inflight: 0 };
    ipState.set(ip, st);
    if (ipState.size > 20000) { // prune idle, unbanned entries only
      const now = Date.now();
      for (const [k, v] of ipState)
        if (v.bannedUntil < now && !v.inflight && now - (v.min.respond.at(-1) || 0) > 3600000) ipState.delete(k);
    }
  }
  if (st.day !== day) { st.day = day; st.dayCount = { respond: 0, tts: 0, stt: 0, sttPartial: 0 }; }
  return st;
}
function strike(st, now) {
  st.strikes = st.strikes.filter((t) => now - t < 600000);
  st.strikes.push(now);
  if (st.strikes.length >= LIMITS.banStrikes) {
    const mins = Math.min(1440, 30 * Math.pow(2, st.banLevel));
    st.bannedUntil = now + mins * 60000;
    st.banLevel = Math.min(6, st.banLevel + 1);
    st.strikes = [];
    console.error("tryworld: ip banned", mins, "min (level", st.banLevel, ")");
  }
}
/* Returns {tier:"paid"|"free"|"rules"} for respond,
   {ok:true} / {ok:false,retryAfter} for tts/stt. Counts the call when
   it is allowed through to an upstream (paid or free). */
function guard(ip, kind) {
  const now = Date.now();
  const st = stateFor(ip);
  const cfg = KIND[kind];
  const degrade = (tier, retryAfter) =>
    kind === "respond" ? { tier, retryAfter } : { ok: false, retryAfter };
  if (st.bannedUntil > now)
    return degrade("rules", Math.ceil((st.bannedUntil - now) / 1000));
  globalMin = globalMin.filter((t) => now - t < 60000);
  st.min[kind] = st.min[kind].filter((t) => now - t < 60000);
  if (st.min[kind].length >= cfg.perMin) {
    if (!cfg.noStrike) strike(st, now);
    return degrade("rules", 60);
  }
  if (!cfg.skipGlobalMin && globalMin.length >= LIMITS.globalPerMin) return degrade("rules", 60);
  if (globalCount[kind] >= cfg.globalDay) return degrade("rules", 3600);
  if (st.dayCount[kind] >= cfg.perDay) {
    if (kind !== "respond") return { ok: false, retryAfter: 3600 };
    /* Free-model tier still counts against minute/global-minute caps,
       so it cannot be hammered either; only the paid daily budget is spared. */
    st.min[kind].push(now); globalMin.push(now);
    return { tier: "free", retryAfter: 3600 };
  }
  st.min[kind].push(now);
  st.dayCount[kind]++;
  if (!cfg.skipGlobalMin) globalMin.push(now);
  globalCount[kind]++;
  return kind === "respond" ? { tier: "paid" } : { ok: true };
}
function acquire(ip) {
  const st = stateFor(ip);
  if (st.inflight >= LIMITS.ipInflight || globalInflight >= LIMITS.globalInflight) return null;
  st.inflight++; globalInflight++;
  return () => { st.inflight--; globalInflight--; };
}
function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = /^[\d.]{7,15}$/.test(xff) || /^[0-9a-fA-F:]{2,45}$/.test(xff)
    ? xff : (req.socket.remoteAddress || "?");
  return ip.replace(/^::ffff:/, "");
}
/* Cross-site embedding would spend the owner's quota from other pages.
   Browsers always send Origin on POST; absent Origin (curl) still gets
   quota limits above. Mismatch = strike + 403. */
function originOk(req, ip) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    if (new URL(origin).host === req.headers.host) return true;
  } catch (e) { /* malformed origin */ }
  strike(stateFor(ip), Date.now());
  return false;
}
function tooMany(res, retryAfter) {
  res.writeHead(429, { "content-type": "application/json; charset=utf-8",
    "retry-after": String(retryAfter || 60) });
  res.end(JSON.stringify({ error: "too many requests", retryAfter: retryAfter || 60 }));
}
/* TTS cache: welcome/repeat lines are identical for every visitor;
   serving them from memory spends zero quota. Bounded LRU ~16MB. */
const ttsCache = new Map();
let ttsCacheBytes = 0;
function ttsCacheGet(key) {
  const buf = ttsCache.get(key);
  if (buf) { ttsCache.delete(key); ttsCache.set(key, buf); }
  return buf || null;
}
function ttsCachePut(key, buf) {
  if (buf.length > 2 * 1024 * 1024) return;
  while (ttsCacheBytes + buf.length > 16 * 1024 * 1024 && ttsCache.size) {
    const k = ttsCache.keys().next().value;
    ttsCacheBytes -= ttsCache.get(k).length;
    ttsCache.delete(k);
  }
  ttsCache.set(key, buf);
  ttsCacheBytes += buf.length;
}

/* ---------- server TTS: Edge neural (free) -> Google free -> key ----------
   agentrouter does not serve gpt-4o-mini-tts/tts-1 (502 in production),
   and browser TTS on Android WebView often never starts, so the nebula
   went silent. Chain now:
   1. Microsoft Edge read-aloud neural TTS, no key, lively young-male
      voice per language (zh-CN-YunxiNeural). Hand-rolled WebSocket
      client (https upgrade + masked frames) — still zero dependencies.
      Note: some datacenter IPs get 403 from Microsoft; that is exactly
      why tier 2 exists. Sec-MS-GEC version floor rises over time;
      bump EDGE_CHROMIUM (env) if handshakes start 403ing everywhere.
   2. Google Translate TTS (free, keyless) — voice is not young-male,
      but speaking beats silence.
   3. Owner key OpenAI-compatible /audio/speech if configured.
   Browser TTS remains the frontend's last resort. */
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_VOICES = {
  zh: "zh-CN-YunxiNeural", en: "en-US-AndrewNeural", ja: "ja-JP-KeitaNeural",
  ko: "ko-KR-InJoonNeural", es: "es-ES-AlvaroNeural", fr: "fr-FR-RemyNeural",
  de: "de-DE-FlorianNeural", pt: "pt-BR-AntonioNeural",
};
function edgeGec() {
  let ticks = Math.floor(Date.now() / 1000) + 11644473600;
  ticks -= ticks % 300;
  return crypto.createHash("sha256")
    .update(String(ticks * 10000000) + EDGE_TOKEN).digest("hex").toUpperCase();
}
function wsFrame(payload, op) {
  const d = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  let h;
  if (d.length < 126) { h = Buffer.alloc(2); h[1] = 0x80 | d.length; }
  else if (d.length < 65536) { h = Buffer.alloc(4); h[1] = 0x80 | 126; h.writeUInt16BE(d.length, 2); }
  else { h = Buffer.alloc(10); h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(d.length), 2); }
  h[0] = 0x80 | (op || 1);
  const m = Buffer.from(d);
  for (let i = 0; i < m.length; i++) m[i] ^= mask[i % 4];
  return Buffer.concat([h, mask, m]);
}
function xmlEscape(t) {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function edgeTts(text, langKey) {
  return new Promise((resolve, reject) => {
    const voice = process.env.EDGE_TTS_VOICE || EDGE_VOICES[langKey] || EDGE_VOICES.zh;
    const chromium = process.env.EDGE_CHROMIUM || "143.0.3650.75";
    const major = chromium.split(".")[0];
    const id = crypto.randomUUID().replace(/-/g, "");
    /* Microsoft migrated read-aloud off speech.platform.bing.com (403 for
       everyone since ~Oct 2026) to api.msedgeservices.com; same token and
       Sec-MS-GEC, key param renamed. Verified live 2026-12-18. */
    const reqPath = "/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=" + EDGE_TOKEN +
      "&Sec-MS-GEC=" + edgeGec() + "&Sec-MS-GEC-Version=1-" + chromium + "&ConnectionId=" + id;
    const req = https.request({
      host: "api.msedgeservices.com", path: reqPath, timeout: 6000,
      headers: {
        Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + major + ".0.0.0 Safari/537.36 Edg/" + major + ".0.0.0",
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        Pragma: "no-cache", "Cache-Control": "no-cache",
        Cookie: "MUID=" + crypto.randomBytes(16).toString("hex").toUpperCase(),
      },
    });
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; req.destroy(); reject(e); } };
    req.on("timeout", () => fail(new Error("edge tts timeout")));
    req.on("error", fail);
    req.on("response", (res) => { res.resume(); fail(new Error("edge tts status " + res.statusCode)); });
    req.on("upgrade", (res, sock) => {
      const timer = setTimeout(() => { sock.destroy(); fail(new Error("edge tts timeout")); }, 20000);
      const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      sock.write(wsFrame("X-Timestamp:" + ts + "\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n" +
        '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}'));
      const ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='" +
        voice.slice(0, 5) + "'><voice name='" + voice +
        "'><prosody pitch='+0%' rate='-5%' volume='+0%'>" + xmlEscape(text) + "</prosody></voice></speak>";
      sock.write(wsFrame("X-RequestId:" + id + "\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:" + ts + "\r\nPath:ssml\r\n\r\n" + ssml));
      let buf = Buffer.alloc(0);
      const chunks = [];
      let frag = null, fragOp = 0;
      sock.on("error", (e) => { clearTimeout(timer); fail(e); });
      sock.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 2) {
          const fin = buf[0] & 0x80, op = buf[0] & 0x0f;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) break;
          let payload = buf.slice(off, off + len);
          buf = buf.slice(off + len);
          if (op === 9) { sock.write(wsFrame(payload, 10)); continue; }
          if (op === 8) continue;
          if (op !== 0) { fragOp = op; frag = [payload]; }
          else if (frag) frag.push(payload);
          if (!fin) continue;
          payload = Buffer.concat(frag || [payload]);
          const curOp = fragOp; frag = null;
          if (curOp === 1) {
            if (payload.toString().includes("Path:turn.end")) {
              clearTimeout(timer);
              const audio = Buffer.concat(chunks);
              sock.end();
              if (!settled) {
                settled = true;
                if (audio.length > 1000) resolve(audio);
                else reject(new Error("edge tts empty"));
              }
            }
          } else if (curOp === 2 && payload.length > 2) {
            const hlen = payload.readUInt16BE(0);
            if (payload.slice(2, 2 + hlen).toString().includes("Path:audio"))
              chunks.push(payload.slice(2 + hlen));
          }
        }
      });
    });
    req.end();
  });
}
async function googleTts(text, langKey) {
  const tl = { zh: "zh-CN", en: "en", ja: "ja", ko: "ko", es: "es", fr: "fr", de: "de", pt: "pt" }[langKey] || "zh-CN";
  const parts = [];
  let rest = text;
  while (rest.length > 180) {
    let cut = rest.lastIndexOf("。", 180);
    if (cut < 60) cut = rest.lastIndexOf("，", 180);
    if (cut < 60) cut = 179;
    parts.push(rest.slice(0, cut + 1)); rest = rest.slice(cut + 1);
  }
  if (rest) parts.push(rest);
  const bufs = [];
  for (const part of parts) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const resp = await fetch("https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=" +
        tl + "&q=" + encodeURIComponent(part), {
        signal: ctrl.signal,
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36" },
      });
      if (!resp.ok) throw new Error("google tts status " + resp.status);
      bufs.push(Buffer.from(await resp.arrayBuffer()));
    } finally { clearTimeout(timer); }
  }
  const audio = Buffer.concat(bufs);
  if (audio.length < 1000) throw new Error("google tts empty");
  return audio;
}
/* tts.ai anonymous free tier: Kokoro, 5000 chars/day/IP, no key.
   zh male voice zm_yunjian verified 2026-12-17 (median F0 ~136Hz,
   ~3s per line, job+poll+download). Only languages with a listed
   male Kokoro voice use this tier; others skip to Google. */
const TTSAI_VOICES = { zh: "zm_yunjian", en: "am_adam", es: "em_alex", pt: "pm_alex" };
async function fetchTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
async function ttsAiTts(text, langKey) {
  const voice = langKey === "zh" && process.env.TTSAI_VOICE
    ? process.env.TTSAI_VOICE : TTSAI_VOICES[langKey];
  if (!voice) throw new Error("tts.ai no male voice for " + langKey);
  const base = (process.env.TTSAI_BASE_URL || "https://api.tts.ai").replace(/\/+$/, "");
  const submit = await fetchTimeout(base + "/v1/tts/", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "kokoro", text, voice, format: "mp3",
      language: langKey, speed: 1.05 }),
  }, 20000);
  if (!submit.ok) throw new Error("tts.ai submit " + submit.status);
  const job = await submit.json();
  if (!job.uuid) throw new Error("tts.ai no uuid");
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const poll = await fetchTimeout(
      base + "/v1/speech/results/?uuid=" + encodeURIComponent(job.uuid), {}, 15000);
    if (!poll.ok) throw new Error("tts.ai poll " + poll.status);
    const st = await poll.json();
    if (st.status === "failed") throw new Error("tts.ai job failed");
    if (st.status === "completed" && (st.result_url || st.url)) {
      const dl = await fetchTimeout(st.result_url || st.url, {}, 20000);
      if (!dl.ok) throw new Error("tts.ai download " + dl.status);
      const buf = Buffer.from(await dl.arrayBuffer());
      if (buf.length < 1000) throw new Error("tts.ai empty");
      return buf;
    }
  }
  throw new Error("tts.ai timeout");
}
/* BreezeBlue TTS (preferred when BREEZEBLUE_API_KEY is set in Render
   env; key never lives in repo/frontend). Official API per
   docs.breezeblue.ai: POST {base}/v1/text-to-speech/{voice_id}
   ?output_format=mp3, header xi-api-key, body {text, model_id,
   language_code, instructions}. The owner's key was verified against
   https://api.breezeblue.ai/v1/models (Bearer) in the check-in space,
   so both that host and the documented https://api.breeze.blue are
   tried, with both auth headers. Voice: BREEZEBLUE_VOICE_ID env wins;
   otherwise auto-discover a young male voice in the reply language
   from the public catalog (GET /v1/voices, gender=male&age=young,
   Mandarin unmarked for zh), preferring bright/energetic/warm tones,
   cached in memory. Any failure (quota 402/429, auth, timeout, empty)
   falls through to the existing Edge -> tts.ai -> Google -> key chain
   so the nebula never goes silent; quota/auth failures also open a
   30-minute circuit breaker so later lines skip straight to fallback
   instead of paying the failed-call latency every time. */
const breezeVoiceCache = new Map(); // langKey -> {voiceId, name, at}
let breezeDownUntil = 0;
function breezeBases() {
  const list = [process.env.BREEZEBLUE_BASE_URL || "https://api.breeze.blue",
    "https://api.breezeblue.ai"];
  return [...new Set(list.map((b) => b.replace(/\/+$/, "")))];
}
function breezeHeaders() {
  return { "content-type": "application/json",
    "xi-api-key": process.env.BREEZEBLUE_API_KEY,
    authorization: "Bearer " + process.env.BREEZEBLUE_API_KEY };
}
async function breezeVoiceId(base, langKey) {
  if (process.env.BREEZEBLUE_VOICE_ID) return process.env.BREEZEBLUE_VOICE_ID;
  const hit = breezeVoiceCache.get(langKey);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.voiceId;
  const q = new URLSearchParams({ voice_type: "default", language_code: langKey,
    gender: "male", age: "young", sort: "trend", page_size: "50" });
  if (langKey === "zh") q.set("accent_mode", "unmarked"); // Mandarin
  const resp = await fetchTimeout(base + "/v1/voices?" + q, { headers: breezeHeaders() }, 15000);
  if (!resp.ok) {
    if ([401, 402, 403, 429].includes(resp.status))
      breezeDownUntil = Date.now() + 30 * 60 * 1000;
    throw new Error("breeze voices " + resp.status);
  }
  const data = await resp.json();
  const voices = (data.voices || []).filter((v) => v.voice_id &&
    v.gender === "male" && v.age === "young");
  if (!voices.length) throw new Error("breeze no young male voice for " + langKey);
  const score = (v) => (v.tone || []).reduce((s, t) => s +
    ({ bright: 3, energetic: 3, warm: 2, friendly: 2, calm: 1, gentle: 1 }[t] || 0), 0);
  voices.sort((a, b) => score(b) - score(a));
  const pick = voices[0];
  breezeVoiceCache.set(langKey, { voiceId: pick.voice_id, name: pick.name || "", at: Date.now() });
  console.log("breeze voice", langKey, pick.voice_id, pick.name || "");
  return pick.voice_id;
}
const BREEZE_INSTRUCTIONS = {
  zh: "用活泼温暖的青年男声自然地说，像二十多岁的年轻人，亲切有朝气，不要播音腔，不要机械感。",
  en: "Speak as a lively, warm young man in his twenties, natural and friendly, never like an announcer or a robot.",
};
async function breezeTts(text, langKey) {
  if (!process.env.BREEZEBLUE_API_KEY || process.env.BREEZEBLUE_TTS === "0")
    throw new Error("breeze not configured");
  if (Date.now() < breezeDownUntil) throw new Error("breeze circuit open");
  const errors = [];
  for (const base of breezeBases()) {
    try {
      const voiceId = await breezeVoiceId(base, langKey);
      const resp = await fetchTimeout(
        base + "/v1/text-to-speech/" + encodeURIComponent(voiceId) + "?output_format=mp3",
        { method: "POST", headers: breezeHeaders(),
          body: JSON.stringify({ text,
            model_id: process.env.BREEZEBLUE_MODEL || "breeze-tts-2",
            language_code: langKey,
            instructions: BREEZE_INSTRUCTIONS[langKey] || BREEZE_INSTRUCTIONS.en }) },
        30000);
      if (!resp.ok) {
        if ([401, 402, 403, 429].includes(resp.status))
          breezeDownUntil = Date.now() + 30 * 60 * 1000;
        throw new Error("breeze tts " + resp.status);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 1000 || buf[0] === 0x7b) throw new Error("breeze tts empty");
      return buf;
    } catch (e) { errors.push(base + ": " + e.message); }
  }
  throw new Error(errors.join("; "));
}
async function serverTts(text, langKey) {
  /* owner's principle: never spend money — free/no-check-in first,
     check-in quota second, purely mechanical last.
     1. Microsoft Edge Yunxi natural (free, no check-in)
     2. BreezeBlue (daily check-in credits)
     3. Kokoro (mechanical), then Google / key as last resorts */
  const errors = [];
  if (process.env.EDGE_TTS !== "0") {
    try { return { buf: await edgeTts(text, langKey), engine: "edge" }; }
    catch (e) { errors.push("edge: " + e.message); }
  }
  if (process.env.BREEZEBLUE_API_KEY) {
    try { return { buf: await breezeTts(text, langKey), engine: "breezeblue" }; }
    catch (e) { errors.push("breeze: " + e.message); }
  }
  if (process.env.TTSAI_TTS !== "0") {
    try { return { buf: await ttsAiTts(text, langKey), engine: "ttsai-kokoro" }; }
    catch (e) { errors.push("ttsai: " + e.message); }
  }
  if (process.env.GOOGLE_TTS !== "0") {
    try { return { buf: await googleTts(text, langKey), engine: "google" }; }
    catch (e) { errors.push("google: " + e.message); }
  }
  if (process.env.LLM_API_KEY) {
    const base = (process.env.TTS_BASE_URL || process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
    const models = process.env.TTS_MODEL ? [process.env.TTS_MODEL] : ["gpt-4o-mini-tts", "tts-1"];
    for (const model of models) {
      try {
        const payload = { model, voice: process.env.TTS_VOICE || "echo", input: text, response_format: "mp3", speed: 1.05 };
        if (model.includes("gpt-4o"))
          payload.instructions = "Speak as a lively, cheerful young man in his early twenties: bright, warm, energetic, natural Mandarin. Not deep, not mechanical, not an announcer.";
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        const resp = await fetch(base + "/audio/speech", {
          method: "POST", signal: ctrl.signal,
          headers: { "content-type": "application/json", authorization: "Bearer " + process.env.LLM_API_KEY },
          body: JSON.stringify(payload) });
        clearTimeout(timer);
        if (!resp.ok) throw new Error("key tts status " + resp.status);
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 1000) throw new Error("key tts empty");
        return { buf, engine: "key" };
      } catch (e) { errors.push(model + ": " + e.message); }
    }
  }
  throw new Error(errors.join("; ") || "no tts engine");
}

/* ---------- server STT: HF Whisper Space -> OVH anon -> owner key ----
   agentrouter does not serve whisper-1 (transcribe 502 in production),
   and Android WebView has no SpeechRecognition, so the nebula could
   hear volume but never words. Chain, all verified 2026-12-17 with a
   Chinese mp3/webm clip ("你好，我今天很开心，想和你聊聊月亮。"):
   1. Hugging Face public Space openai/whisper (Whisper large-v3,
      Gradio API, no key): exact transcript in ~3-4s. Quirk: the Space
      rejects webm/wav/ogg/m4a by extension but decodes any container
      named voice.mp3 (its ffmpeg sniffs content) — so always upload
      as voice.mp3. Public demo: queue/pauses possible, audio goes to
      HF. Env: HF_STT=0 off, HF_STT_SPACE / HF_STT_API to repoint.
   2. OVHcloud AI Endpoints anonymous Whisper (no key, 2 req/min/IP
      per model; turbo + v3 alternate for 4/min). Datacenter IPs may
      already be exhausted (429 seen from this host) — hence tier 2.
      Env: OVH_STT=0 off, OVH_STT_TOKEN for an authenticated token.
   3. Owner key OpenAI-compatible /audio/transcriptions if configured
      (STT_BASE_URL / STT_MODEL), for when a working key exists.
   Kilo/OpenRouter free audio models were tested and rejected: the
   gateway strips audio (audio_tokens=0) and the model hallucinates. */
async function hfStt(audio, space, api) {
  space = space || process.env.HF_STT_SPACE || "openai-whisper";
  api = api || process.env.HF_STT_API || "predict";
  const base = "https://" + space + ".hf.space/gradio_api";
  const auth = process.env.HF_TOKEN
    ? { authorization: "Bearer " + process.env.HF_TOKEN } : {};
  const form = new FormData();
  form.append("files", new Blob([audio], { type: "audio/mpeg" }), "voice.mp3");
  const up = await fetchTimeout(base + "/upload",
    { method: "POST", body: form, headers: auth }, 30000);
  if (!up.ok) throw new Error("hf upload " + up.status);
  const paths = await up.json();
  if (!Array.isArray(paths) || !paths[0]) throw new Error("hf upload empty");
  const call = await fetchTimeout(base + "/call/" + api, {
    method: "POST", headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({ data: [
      { path: paths[0], orig_name: "voice.mp3", mime_type: "audio/mpeg",
        meta: { _type: "gradio.FileData" } },
      "transcribe",
    ] }),
  }, 30000);
  if (!call.ok) throw new Error("hf call " + call.status);
  const { event_id: eventId } = await call.json();
  if (!eventId) throw new Error("hf no event_id");
  const stream = await fetchTimeout(
    base + "/call/" + api + "/" + encodeURIComponent(eventId),
    { headers: auth }, 90000);
  if (!stream.ok || !stream.body) throw new Error("hf stream " + stream.status);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", event = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (event === "error") {
          let detail = data.slice(0, 160);
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.error) detail = String(parsed.error).slice(0, 160);
          } catch (e) { /* data:null = anonymous ZeroGPU quota */ }
          throw new Error("hf space error: " + detail);
        }
        if (event === "complete") {
          const parsed = JSON.parse(data);
          const text = Array.isArray(parsed) ? String(parsed[0] || "") : "";
          if (!text.trim()) throw new Error("hf empty transcript");
          return text.trim();
        }
      }
    }
  }
  throw new Error("hf stream ended");
}
async function openAiStt({ base, apiKey, model, audio, type, ext, lang, timeoutMs }) {
  const form = new FormData();
  form.append("file", new Blob([audio], { type }), "voice." + ext);
  form.append("model", model);
  if (lang) form.append("language", lang);
  const headers = {};
  if (apiKey) headers.authorization = "Bearer " + apiKey;
  const resp = await fetchTimeout(base.replace(/\/+$/, "") + "/audio/transcriptions",
    { method: "POST", headers, body: form }, timeoutMs || 45000);
  if (!resp.ok) throw new Error("stt status " + resp.status);
  const data = await resp.json();
  const text = String(data.text || "").trim();
  if (!text) throw new Error("stt empty");
  return text;
}
/* Anonymous HF ZeroGPU quota is per-IP and sporadic: in production
   testing 2026-12-17 the same clip succeeded ~1 in 3 calls, failing
   fast with event:error data:null. Rotate across three Whisper
   endpoints (two Spaces) with a short pause between rounds; a single
   visitor sentence then usually lands within ~2 rounds. NOTE: an
   HF_TOKEN does NOT lift Space ZeroGPU quota (verified 2026-12-18:
   3x 502 hf space error:null with owner token set) — hence the two
   authenticated tiers in serverTranscribe ahead of the Spaces. */
const HF_STT_ENDPOINTS = [
  ["openai-whisper", "predict"],
  ["hf-audio-whisper-large-v3", "transcribe_1"],
  ["hf-audio-whisper-large-v3", "transcribe"],
];
let hfRotate = 0;
async function serverTranscribe(audio, type, ext, lang, partial) {
  const errors = [];
  /* Tier 1: SiliconFlow SenseVoiceSmall (free tier, owner key).
     Official docs list only file+model — no language field, so lang
     is deliberately not sent. */
  if (process.env.SILICONFLOW_API_KEY) {
    const model = process.env.SILICONFLOW_STT_MODEL || "FunAudioLLM/SenseVoiceSmall";
    try {
      const text = await openAiStt({
        base: process.env.SILICONFLOW_BASE_URL || "https://api.siliconflow.cn/v1",
        apiKey: process.env.SILICONFLOW_API_KEY,
        model, audio, type, ext, timeoutMs: partial ? 5000 : 30000 });
      return { text, engine: "siliconflow", model, partial: !!partial };
    } catch (e) { errors.push("siliconflow: " + e.message); }
  }
  /* Interim captions are siliconflow-only: it is the one fast free
     tier. Falling through to the HF Space chain would take seconds
     and clog the caption pipeline, so a partial that cannot use it
     simply yields no caption; the final transcript (full audio,
     after the visitor stops) still runs the whole chain and
     corrects whatever the interim line showed. SiliconFlow has no
     documented streaming ASR endpoint, hence chunked re-uploads. */
  if (partial) throw new Error(errors.join("; ") || "partial: siliconflow not configured");
  /* Tier 2: HF Inference Providers router (OpenAI-compatible,
     documented at huggingface.co/docs/inference-providers/routing).
     Needs a token allowed to call Inference Providers; a plain READ
     token may 401/403 — fail fast into the Space tier below. */
  if (process.env.HF_TOKEN) {
    const model = process.env.HF_STT_MODEL || "openai/whisper-large-v3";
    try {
      const text = await openAiStt({
        base: "https://router.huggingface.co/v1",
        apiKey: process.env.HF_TOKEN,
        model, audio, type, ext, lang, timeoutMs: 30000 });
      return { text, engine: "hf-inference", model };
    } catch (e) { errors.push("hf-inference: " + e.message); }
  }
  if (process.env.HF_STT !== "0") {
    const rounds = envInt("HF_STT_ROUNDS", 3, 1, 5);
    for (let round = 0; round < rounds; round++) {
      if (round) await new Promise((r) => setTimeout(r, 1500));
      for (let i = 0; i < HF_STT_ENDPOINTS.length; i++) {
        const [space, api] = HF_STT_ENDPOINTS[(hfRotate + i) % HF_STT_ENDPOINTS.length];
        try {
          const text = await hfStt(audio, space, api);
          hfRotate = (hfRotate + i + 1) % HF_STT_ENDPOINTS.length;
          return { text, engine: "hf-whisper", model: "whisper-large-v3" };
        } catch (e) { errors.push("hf/" + space + "/" + api + ": " + e.message); }
      }
    }
    hfRotate = (hfRotate + 1) % HF_STT_ENDPOINTS.length;
  }
  if (process.env.OVH_STT !== "0") {
    const ovhBase = process.env.OVH_STT_BASE_URL ||
      "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1";
    for (const model of ["whisper-large-v3-turbo", "whisper-large-v3"]) {
      try {
        return { text: await openAiStt({ base: ovhBase,
          apiKey: process.env.OVH_STT_TOKEN || null,
          model, audio, type, ext, lang }), engine: "ovh-whisper", model };
      } catch (e) { errors.push("ovh/" + model + ": " + e.message); }
    }
  }
  if (process.env.LLM_API_KEY) {
    const base = process.env.STT_BASE_URL || process.env.LLM_BASE_URL ||
      "https://api.openai.com/v1";
    const models = process.env.STT_MODEL
      ? [process.env.STT_MODEL] : ["whisper-1", "gpt-4o-mini-transcribe"];
    for (const model of models) {
      try {
        return { text: await openAiStt({ base, apiKey: process.env.LLM_API_KEY,
          model, audio, type, ext, lang }), engine: "key-whisper", model };
      } catch (e) { errors.push("key/" + model + ": " + e.message); }
    }
  }
  throw new Error(errors.join("; ") || "no stt engine");
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("ok");
    }
    if (u.pathname === "/api/status") {
      return sendJson(res, 200, {
        llmKeyConfigured: !!process.env.LLM_API_KEY,
        llmBase: process.env.LLM_API_KEY
          ? (process.env.LLM_BASE_URL || "https://api.openai.com/v1") : null,
        llmModel: process.env.LLM_API_KEY ? (process.env.LLM_MODEL || "gpt-4o-mini") : null,
        freeFallback: process.env.LLM_FREE_FALLBACK !== "0",
        freeModel: process.env.LLM_FREE_MODEL || "kilo-auto/free",
        llmChain: "siliconflow-qwen3-8b>siliconflow-glm-4-9b>kilo-free>agentrouter>rules",
        sttConfigured: true,
        sttEngine: (process.env.SILICONFLOW_API_KEY ? "siliconflow>" : "") +
          (process.env.HF_TOKEN ? "hf-inference>" : "") +
          "hf-space>ovh-whisper>key-whisper",
        siliconflowConfigured: !!process.env.SILICONFLOW_API_KEY,
        hfTokenConfigured: !!process.env.HF_TOKEN,
        sttModel: process.env.STT_MODEL || "whisper-large-v3",
        ttsConfigured: true,
        ttsEngine: "edge-yunxi>" +
          (process.env.BREEZEBLUE_API_KEY ? "breezeblue>" : "") +
          "ttsai-kokoro>google>key",
        breezeConfigured: !!process.env.BREEZEBLUE_API_KEY,
        breezeVoice: process.env.BREEZEBLUE_VOICE_ID ||
          (breezeVoiceCache.get("zh") || {}).voiceId || "auto:zh-male-young",
        breezeModel: process.env.BREEZEBLUE_MODEL || "breeze-tts-2",
        ttsVoice: process.env.EDGE_TTS_VOICE || EDGE_VOICES.zh,
        ttsModel: process.env.TTS_MODEL || "gpt-4o-mini-tts",
        usageToday: { ...globalCount },
        limits: { respondPerMin: LIMITS.respondPerMin, respondPerDay: LIMITS.respondPerDay,
          ttsPerMin: LIMITS.ttsPerMin, ttsPerDay: LIMITS.ttsPerDay,
          sttPerMin: LIMITS.sttPerMin, sttPerDay: LIMITS.sttPerDay,
          sttPartialPerMin: LIMITS.sttPartialPerMin, sttPartialPerDay: LIMITS.sttPartialPerDay,
          globalRespondPerDay: LIMITS.globalRespondPerDay,
          globalTtsPerDay: LIMITS.globalTtsPerDay,
          globalSttPerDay: LIMITS.globalSttPerDay },
      });
    }
    if (u.pathname === "/api/visit") {
      const id = u.searchParams.get("id") || String(Math.random());
      if (!seen.has(id)) { if (seen.size > 100000) seen.clear(); seen.add(id); visitors++; }
      return sendJson(res, 200, { visitors, uptime: Date.now() - start, emotions });
    }
    if (u.pathname === "/api/presence" && req.method === "POST") {
      const body = await readBody(req, 4096).catch(() => "");
      let args = {};
      try { args = JSON.parse(body) || {}; } catch (e) { /* defaults */ }
      if (presence.size > 5000 && !presence.has(String(args.id || "").slice(0, 64)))
        return sendJson(res, 429, { error: "too many requests" });
      const id = String(args.id || "").slice(0, 64) || "anon-" + Math.random();
      const city = String(args.city || args.region || "当前区域").slice(0, 32);
      const district = String(args.district || "").slice(0, 16);
      const country = String(args.country || "").slice(0, 32);
      const name = String(args.name || "").replace(/[<>]/g, "").slice(0, 12);
      const now = Date.now();
      const prev = presence.get(id);
      const knockSeq = Math.max(0, Math.min(1e6, Number(args.knockSeq) || 0));
      const knockTarget = String(args.knockTarget || "").slice(0, 64);
      const knockTimes = prev ? (prev.knockTimes || {}) : {};
      /* targeted knock, anti-spam: same sender at most one delivered knock / 30s */
      if (knockSeq > ((prev && prev.knockSeq) || 0) && knockTarget && knockTarget !== id) {
        const target = presence.get(knockTarget);
        const lastKnockAt = ((prev && prev.knockTimes) || {})[knockTarget] || 0;
        if (target && now - lastKnockAt > 30000) {
          target.pendingKnocks = target.pendingKnocks || [];
          if (target.pendingKnocks.length < 5)
            target.pendingKnocks.push({ fromId: id, fromName: name || (district ? district + "的一颗星" : city + "的一颗星") });
          knockTimes[knockTarget] = now;
        }
      }
      const myKnocks = prev ? (prev.pendingKnocks || []) : [];
      presence.set(id, { region: city, city, district, country, name, lastSeen: now,
        knockSeq, pendingKnocks: [], knockTimes });
      for (const [k, v] of presence) if (now - v.lastSeen > 45000) presence.delete(k);
      /* peers: same district first, then city, country, global (cold-start widening) */
      const peers = [];
      for (const [k, v] of presence) {
        if (k === id) continue;
        const scope = district && v.district === district && v.city === city ? "district"
          : v.city === city ? "city" : country && v.country === country ? "country" : "global";
        peers.push({ id: k, name: v.name || "", city: v.city, district: v.district || "", scope,
          rank: { district: 0, city: 1, country: 2, global: 3 }[scope] });
      }
      peers.sort((a, b) => a.rank - b.rank);
      let regionCount = 0;
      for (const v of presence.values()) if (v.city === city) regionCount++;
      return sendJson(res, 200, {
        global: Math.max(1, presence.size),
        regionCount: Math.max(1, regionCount),
        region: city,
        peers: peers.slice(0, 7).map(({ rank, ...rest }) => rest),
        knocks: myKnocks,
      });
    }
    if (u.pathname === "/api/emotion" && req.method === "POST") {
      const body = await readBody(req, 4096).catch(() => "");
      try {
        const e = ["calm","happy","tense","sad","excited","平静","开心","紧张","低落","兴奋"].includes(JSON.parse(body).emotion) ? JSON.parse(body).emotion : "平静";
        emotions[e] = (emotions[e] || 0) + 1;
      } catch (e) { /* ignore malformed */ }
      return sendJson(res, 200, { emotions });
    }
    if (u.pathname === "/api/transcribe" && req.method === "POST") {
      const ip = clientIp(req);
      if (!originOk(req, ip)) return sendJson(res, 403, { error: "forbidden origin" });
      const partial = u.searchParams.get("partial") === "1";
      const gate = guard(ip, partial ? "sttPartial" : "stt");
      if (!gate.ok) return tooMany(res, gate.retryAfter);
      const release = acquire(ip);
      if (!release) return tooMany(res, 5);
      try {
        const chunks = []; let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 2.5 * 1024 * 1024) {
            strike(stateFor(ip), Date.now());
            return sendJson(res, 413, { error: "too large" });
          }
          chunks.push(c);
        }
        let audio = Buffer.concat(chunks);
        /* Frontend sends the raw blob; also accept multipart/form-data
           (curl -F file=@x.mp3) by extracting the file part, otherwise
           the multipart wrapper bytes corrupt the audio for Whisper. */
        const rawType = String(req.headers["content-type"] || "");
        if (/^multipart\/form-data/i.test(rawType)) {
          const boundary = (/boundary=(.+)$/.exec(rawType) || [])[1];
          if (boundary) {
            const parts = audio.toString("latin1").split("--" + boundary.trim());
            let best = null;
            for (const part of parts) {
              const headEnd = part.indexOf("\r\n\r\n");
              if (headEnd < 0) continue;
              let body = part.slice(headEnd + 4);
              if (body.endsWith("\r\n")) body = body.slice(0, -2);
              if (!best || body.length > best.length) best = body;
            }
            if (best) audio = Buffer.from(best, "latin1");
          }
        }
        if (audio.length < 1000) return sendJson(res, 400, { error: "audio too small" });
        const type = rawType.split(";")[0].startsWith("audio/")
          ? rawType.split(";")[0] : "audio/mpeg";
        const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg"
          : type.includes("mpeg") ? "mp3" : "webm";
        const lang = (u.searchParams.get("language") || "zh-CN").split("-")[0];
        const out = await serverTranscribe(audio, type, ext, lang, partial);
        return sendJson(res, 200, out);
      } catch (e) {
        /* a failed interim caption is not an error worth surfacing:
           empty text, the next chunk or the final will land */
        if (partial) return sendJson(res, 200, { text: "", partial: true });
        console.error("transcribe failed:", e.message);
        return sendJson(res, 502, { error: "transcribe failed",
          detail: String(e.message || "").slice(0, 300) });
      } finally { release(); }
    }
    if (u.pathname === "/api/tts" && req.method === "POST") {
      const ip = clientIp(req);
      if (!originOk(req, ip)) return sendJson(res, 403, { error: "forbidden origin" });
      const body = await readBody(req, 4096).catch(() => "");
      let args = {}; try { args = JSON.parse(body) || {}; } catch (e) {}
      const text = String(args.text || "").trim().slice(0, 240);
      if (!text) return sendJson(res, 400, { error: "text required" });
      const langKey = inferLanguage({ utterance: text, language: args.language })
        .toLowerCase().split("-")[0];
      const cacheKey = langKey + "|" + text;
      const cached = ttsCacheGet(cacheKey);
      if (cached) {
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": cached.length, "cache-control": "no-store" });
        return res.end(cached);
      }
      const gate = guard(ip, "tts");
      if (!gate.ok) return tooMany(res, gate.retryAfter);
      const release = acquire(ip);
      if (!release) return tooMany(res, 5);
      try {
        const { buf, engine } = await serverTts(text, langKey);
        ttsCachePut(cacheKey, buf);
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": buf.length,
          "cache-control": "no-store", "x-tts-engine": engine });
        return res.end(buf);
      } catch (e) {
        console.error("tts failed:", e.message);
        return sendJson(res, 502, { error: "tts failed" });
      } finally { release(); }
    }
    if ((u.pathname === "/api/respond" || u.pathname === "/api/reply") && req.method === "POST") {
      const ip = clientIp(req);
      if (!originOk(req, ip)) return sendJson(res, 403, { error: "forbidden origin" });
      const body = await readBody(req, 16384).catch(() => "");
      let args = {};
      try { args = JSON.parse(body) || {}; } catch (e) { /* defaults below */ }
      if (!args.utterance || typeof args.utterance !== "string")
        return sendJson(res, 400, { error: "utterance required" });
      args.utterance = args.utterance.slice(0, 500);
      if (Array.isArray(args.history)) args.history = args.history.slice(-8);
      const gate = guard(ip, "respond");
      if (gate.tier === "rules") return sendJson(res, 200, await llmReply(args, "rules"));
      const release = acquire(ip);
      if (!release) return sendJson(res, 200, await llmReply(args, "rules"));
      try { return sendJson(res, 200, await llmReply(args, gate.tier)); }
      finally { release(); }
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
    const headers = { "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "cache-control": "no-cache" };
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
      headers["content-encoding"] = "gzip";
      headers["content-length"] = htmlGzip.length;
      res.writeHead(200, headers);
      return res.end(htmlGzip);
    }
    headers["content-length"] = html.length;
    res.writeHead(200, headers);
    res.end(html);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: "server error" });
    else res.end();
  }
});

server.listen(process.env.PORT || 3000, () => console.log("tryworld listening"));

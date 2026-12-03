// Бот-дневник калорий: Telegram + Gemini + Cloudflare D1 + Mini App (папка public)

const DEFAULT_GOAL = 2000;
const EDIT_TTL_SEC = 15 * 60;

class UserError extends Error {}

/* ------------------------------ утилиты ------------------------------ */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const r1 = (n) => Math.round(n * 10) / 10;
const nowSec = () => Math.floor(Date.now() / 1000);

function localParts(env, d = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: env.TIMEZONE || "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}

/* ------------------------------ Telegram ------------------------------ */

const tgBase = (env) => env.TELEGRAM_API || "https://api.telegram.org";

async function tg(env, method, body = {}) {
  const res = await fetch(`${tgBase(env)}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

// Для необязательных вызовов: ошибку глотаем (например, «message is not modified»)
async function tgSafe(env, method, body) {
  try {
    return await tg(env, method, body);
  } catch (e) {
    console.error(e.message);
    return null;
  }
}

async function downloadFile(env, fileId) {
  const info = await tg(env, "getFile", { file_id: fileId });
  const res = await fetch(`${tgBase(env)}/file/bot${env.BOT_TOKEN}/${info.file_path}`);
  if (!res.ok) throw new UserError("Не удалось скачать фото из Telegram. Попробуй отправить ещё раз.");
  const buf = await res.arrayBuffer();
  const ext = String(info.file_path).split(".").pop().toLowerCase();
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  return { b64: toBase64(buf), mime };
}

// Проверка подписи initData из Mini App
async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
const toHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

async function verifyInitData(env, initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dcs = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");
  const secret = await hmac(new TextEncoder().encode("WebAppData"), env.BOT_TOKEN);
  const calc = toHex(await hmac(secret, dcs));
  if (calc.length !== hash.length) return null;
  let diff = 0;
  for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff !== 0) return null;
  const age = nowSec() - Number(params.get("auth_date") || 0);
  if (age > 48 * 3600) return null;
  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

/* ------------------------------ Gemini ------------------------------ */

const SYSTEM_PROMPT = `Ты опытный нутрициолог и считаешь КБЖУ еды по фото или описанию.
Правила:
- Названия на русском, короткие. Разбей блюдо на компоненты (не больше 8).
- Вес оценивай для готового блюда в том виде, как оно на тарелке, ориентируясь на размер посуды, приборов и соседних предметов.
- Учитывай масло для жарки, соусы, заправки и сахар в напитках, если они вероятны, но не выдумывай лишнего.
- protein, fat, carbs в граммах на указанный вес компонента. Значения реалистичные, без округления до «красивых» чисел.
- Если на фото нет еды или напитка, верни is_food=false и пустой items.
- В note одна короткая фраза (до 120 символов) о главной неопределённости, например «масло не видно, заложил ~10 г». Если неопределённости нет, оставь пустую строку.
- Если пользователь указал вес или состав, считай его приоритетнее своих догадок.`;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    is_food: { type: "BOOLEAN" },
    name: { type: "STRING" },
    note: { type: "STRING" },
    confidence: { type: "STRING", enum: ["high", "medium", "low"] },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          grams: { type: "NUMBER" },
          kcal: { type: "NUMBER" },
          protein: { type: "NUMBER" },
          fat: { type: "NUMBER" },
          carbs: { type: "NUMBER" },
        },
        required: ["name", "grams", "kcal", "protein", "fat", "carbs"],
      },
    },
  },
  required: ["is_food", "name", "items"],
};

async function askGemini(env, { image, text, previous }) {
  if (!env.GEMINI_API_KEY) throw new UserError("Не задан GEMINI_API_KEY.");
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const base = env.GEMINI_API || "https://generativelanguage.googleapis.com";

  let prompt;
  if (previous) {
    prompt =
      `Ранее ты оценил эту еду так: ${JSON.stringify(previous)}.\n` +
      `Пользователь исправляет: «${text}».\n` +
      `Верни полный обновлённый результат с учётом исправления.`;
  } else if (image) {
    prompt = "Определи еду на фото и посчитай вес и КБЖУ каждого компонента." +
      (text ? `\nПодпись пользователя: «${text}».` : "");
  } else {
    prompt = `Пользователь описал приём пищи текстом: «${text}». Оцени вес и КБЖУ каждого компонента.`;
  }

  const parts = [];
  if (image) parts.push({ inlineData: { mimeType: image.mime, data: image.b64 } });
  parts.push({ text: prompt });

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.2,
    },
  };

  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(`${base}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
    });
    if (res.status !== 503 && res.status !== 500) break;
    await new Promise((r) => setTimeout(r, 1500));
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("Gemini error", res.status, errText.slice(0, 500));
    if (res.status === 429)
      throw new UserError("Упёрлись в лимит бесплатного Gemini (запросов в минуту или в день). Попробуй через минуту или завтра.");
    if (res.status === 404)
      throw new UserError(`Модель «${model}» не найдена. Замени GEMINI_MODEL в wrangler.toml на актуальную из Google AI Studio.`);
    if (res.status === 400 || res.status === 403)
      throw new UserError(`Gemini отказал (${res.status}). Проверь ключ GEMINI_API_KEY и доступ к модели.`);
    throw new UserError(`Gemini сейчас недоступен (${res.status}). Попробуй чуть позже.`);
  }

  const data = await res.json();
  const cand = data.candidates?.[0];
  const textOut = (cand?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  if (!textOut) throw new UserError("Gemini не вернул ответ (возможно, сработал фильтр). Попробуй другое фото.");
  try {
    return JSON.parse(textOut);
  } catch {
    throw new UserError("Не получилось разобрать ответ модели. Попробуй ещё раз.");
  }
}

// Приводим ответ модели к единому виду. Калории считаем из БЖУ (4/4/9),
// чтобы цифры в дневнике всегда сходились.
function normalize(raw) {
  if (!raw || raw.is_food === false) return null;
  const items = (raw.items || [])
    .map((i) => {
      const protein = num(i.protein);
      const fat = num(i.fat);
      const carbs = num(i.carbs);
      return {
        name: String(i.name || "").trim().slice(0, 80),
        grams: Math.round(num(i.grams)),
        protein: r1(protein),
        fat: r1(fat),
        carbs: r1(carbs),
        kcal: Math.round(4 * protein + 4 * carbs + 9 * fat),
      };
    })
    .filter((i) => i.name);
  if (!items.length) return null;
  const sum = (k) => items.reduce((a, i) => a + i[k], 0);
  return {
    name: String(raw.name || items[0].name).trim().slice(0, 80),
    grams: Math.round(sum("grams")),
    kcal: Math.round(sum("kcal")),
    protein: r1(sum("protein")),
    fat: r1(sum("fat")),
    carbs: r1(sum("carbs")),
    items,
    note: String(raw.note || "").trim().slice(0, 160),
  };
}

/* ------------------------------ база данных ------------------------------ */

const rowToMeal = (r) => ({
  id: r.id,
  date: r.date,
  time: r.time,
  name: r.name,
  grams: r.grams,
  kcal: r.kcal,
  protein: r.protein,
  fat: r.fat,
  carbs: r.carbs,
  items: r.items ? JSON.parse(r.items) : [],
  note: r.note || "",
});

async function saveMeal(env, r, { fileId = null, source = "photo", date, time } = {}) {
  const lp = localParts(env);
  const res = await env.DB.prepare(
    `INSERT INTO meals (date,time,ts,name,grams,kcal,protein,fat,carbs,items,note,file_id,source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
    .bind(
      date || lp.date, time || lp.time, nowSec(), r.name, r.grams, r.kcal, r.protein, r.fat, r.carbs,
      JSON.stringify(r.items || []), r.note || "", fileId, source
    )
    .run();
  return { id: res.meta.last_row_id, date: date || lp.date };
}

async function updateMeal(env, id, r) {
  await env.DB.prepare(
    `UPDATE meals SET name=?, grams=?, kcal=?, protein=?, fat=?, carbs=?, items=?, note=? WHERE id=?`
  )
    .bind(r.name, r.grams, r.kcal, r.protein, r.fat, r.carbs, JSON.stringify(r.items || []), r.note || "", id)
    .run();
}

async function getMeal(env, id) {
  return env.DB.prepare("SELECT * FROM meals WHERE id=?").bind(id).first();
}

async function dayTotals(env, date) {
  const t = await env.DB.prepare(
    `SELECT COALESCE(SUM(kcal),0) kcal, COALESCE(SUM(protein),0) protein, COALESCE(SUM(fat),0) fat,
            COALESCE(SUM(carbs),0) carbs, COUNT(*) n FROM meals WHERE date=?`
  )
    .bind(date)
    .first();
  return { kcal: Math.round(t.kcal), protein: r1(t.protein), fat: r1(t.fat), carbs: r1(t.carbs), n: t.n };
}

async function getGoal(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key='goal'").first();
  const g = Number(r?.value);
  return g > 0 ? g : DEFAULT_GOAL;
}

async function setGoal(env, kcal) {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('goal',?)").bind(String(kcal)).run();
}

async function computeStreak(env, today) {
  const rows = await env.DB.prepare("SELECT DISTINCT date FROM meals ORDER BY date DESC LIMIT 400").all();
  const set = new Set(rows.results.map((r) => r.date));
  let cursor = set.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (set.has(cursor)) {
    n++;
    cursor = addDays(cursor, -1);
  }
  return { streak: n, loggedToday: set.has(today) };
}

/* ------------------------------ сообщения бота ------------------------------ */

function mealText(m, totals, goal) {
  const lines = [
    `🍽 ${m.name}`,
    `≈ ${m.kcal} ккал · ${m.grams} г`,
    `Б ${Math.round(m.protein)} г · Ж ${Math.round(m.fat)} г · У ${Math.round(m.carbs)} г`,
  ];
  if (m.items.length > 1) {
    lines.push("");
    for (const i of m.items) lines.push(`• ${i.name}: ${i.grams} г, ${i.kcal} ккал`);
  }
  if (m.note) lines.push("", `💡 ${m.note}`);
  if (totals) lines.push("", `📅 За день: ${totals.kcal} из ${goal} ккал`);
  return lines.join("\n");
}

const mealKeyboard = (id, origin) => ({
  inline_keyboard: [
    [
      { text: "✏️ Исправить", callback_data: `edit:${id}` },
      { text: "⭐ В избранное", callback_data: `fav:${id}` },
      { text: "🗑 Удалить", callback_data: `del:${id}` },
    ],
    [{ text: "📖 Открыть дневник", web_app: { url: origin } }],
  ],
});

const HELP_TEXT =
  "Привет! Я считаю калории и БЖУ.\n\n" +
  "📸 Пришли фото еды. Можно с подписью, например «200 г гречки».\n" +
  "✍️ Или опиши словами: «2 яйца и тост с маслом».\n" +
  "📖 Кнопка «Дневник» слева от поля ввода открывает дневник дня и статистику.\n\n" +
  "Команды:\n" +
  "/today: итоги за сегодня\n" +
  "/goal 2200: дневная цель по калориям\n" +
  "/undo: удалить последнюю запись\n" +
  "/cancel: отменить исправление\n\n" +
  "Цифры приблизительные: ошибка в 20–30% на блюдо нормальна. Если видишь, что модель ошиблась, жми «Исправить».";

async function processFood(env, chatId, origin, { fileId, text, previous, mealId }) {
  const wait = await tg(env, "sendMessage", { chat_id: chatId, text: "⏳ Считаю…" });
  const edit = (t, markup) =>
    tgSafe(env, "editMessageText", {
      chat_id: chatId,
      message_id: wait.message_id,
      text: t,
      ...(markup ? { reply_markup: markup } : {}),
    });
  try {
    const image = fileId ? await downloadFile(env, fileId) : null;
    const raw = await askGemini(env, { image, text, previous });
    const r = normalize(raw);
    if (!r) {
      await edit("🤔 Не вижу здесь еды. Пришли фото блюда или опиши словами, что ты съел.");
      return;
    }
    let id, date;
    if (mealId) {
      await updateMeal(env, mealId, r);
      id = mealId;
      date = (await getMeal(env, mealId)).date;
    } else {
      ({ id, date } = await saveMeal(env, r, { fileId, source: fileId ? "photo" : "text" }));
    }
    const [totals, goal] = await Promise.all([dayTotals(env, date), getGoal(env)]);
    await edit(mealText(r, totals, goal), mealKeyboard(id, origin));
  } catch (e) {
    console.error(e);
    await edit(e instanceof UserError ? `⚠️ ${e.message}` : `⚠️ Ошибка: ${e.message}`);
  }
}

async function handleMessage(env, msg, origin) {
  if (msg.chat?.type !== "private") return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const reply = (text, extra = {}) => tg(env, "sendMessage", { chat_id: chatId, text, ...extra });

  if (!env.OWNER_ID) {
    await reply(
      `Привет! Твой Telegram ID: ${userId}\n\nДобавь его как секрет OWNER_ID (npx wrangler secret put OWNER_ID), и бот начнёт работать только для тебя.`
    );
    return;
  }
  if (String(userId) !== String(env.OWNER_ID)) {
    await reply("Этот бот приватный.");
    return;
  }

  const text = (msg.text || "").trim();

  if (text.startsWith("/")) {
    const [cmd, ...args] = text.split(/\s+/);
    const c = cmd.split("@")[0].toLowerCase();
    if (c === "/start" || c === "/help") {
      await reply(HELP_TEXT, { reply_markup: { inline_keyboard: [[{ text: "📖 Открыть дневник", web_app: { url: origin } }]] } });
    } else if (c === "/today") {
      const { date } = localParts(env);
      const [t, goal] = await Promise.all([dayTotals(env, date), getGoal(env)]);
      await reply(
        t.n
          ? `📅 Сегодня: ${t.kcal} из ${goal} ккал\nБ ${Math.round(t.protein)} г · Ж ${Math.round(t.fat)} г · У ${Math.round(t.carbs)} г\nПриёмов пищи: ${t.n}`
          : "Сегодня ещё ничего не записано. Пришли фото еды 📸"
      );
    } else if (c === "/goal") {
      const g = Math.round(Number(args[0]));
      if (!(g >= 800 && g <= 6000)) {
        await reply(`Цель сейчас ${await getGoal(env)} ккал. Чтобы изменить, напиши, например: /goal 2200`);
      } else {
        await setGoal(env, g);
        await reply(`Готово, дневная цель: ${g} ккал.`);
      }
    } else if (c === "/undo") {
      const last = await env.DB.prepare("SELECT id, name FROM meals ORDER BY id DESC LIMIT 1").first();
      if (!last) await reply("Удалять нечего.");
      else {
        await env.DB.prepare("DELETE FROM meals WHERE id=?").bind(last.id).run();
        await reply(`🗑 Удалено: ${last.name}`);
      }
    } else if (c === "/cancel") {
      await env.DB.prepare("DELETE FROM state WHERE key='pending_edit'").run();
      await reply("Ок, отменил.");
    } else {
      await reply("Не знаю такой команды. Напиши /help.");
    }
    return;
  }

  const photo = msg.photo?.[msg.photo.length - 1];
  const doc = msg.document?.mime_type?.startsWith("image/") ? msg.document : null;
  const fileId = photo?.file_id || doc?.file_id;
  if (fileId) {
    await env.DB.prepare("DELETE FROM state WHERE key='pending_edit'").run();
    await processFood(env, chatId, origin, { fileId, text: msg.caption });
    return;
  }

  if (text) {
    // Ждём ли исправления к последней записи?
    const st = await env.DB.prepare("SELECT value, ts FROM state WHERE key='pending_edit'").first();
    if (st && nowSec() - st.ts < EDIT_TTL_SEC) {
      await env.DB.prepare("DELETE FROM state WHERE key='pending_edit'").run();
      const row = await getMeal(env, Number(st.value));
      if (row) {
        const m = rowToMeal(row);
        await processFood(env, chatId, origin, {
          fileId: row.file_id,
          text,
          mealId: m.id,
          previous: { name: m.name, items: m.items, note: m.note },
        });
        return;
      }
    }
    await processFood(env, chatId, origin, { text });
    return;
  }

  await reply("Пришли фото еды или опиши её словами 🙂");
}

async function handleCallback(env, cb, origin) {
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const answer = (text) => tgSafe(env, "answerCallbackQuery", { callback_query_id: cb.id, text });

  if (!env.OWNER_ID || String(cb.from?.id) !== String(env.OWNER_ID)) {
    await answer("Бот приватный");
    return;
  }
  const [action, idStr] = String(cb.data || "").split(":");
  const id = Number(idStr);
  const row = id ? await getMeal(env, id) : null;

  if (!row) {
    await answer("Запись уже удалена");
    return;
  }

  if (action === "del") {
    await env.DB.prepare("DELETE FROM meals WHERE id=?").bind(id).run();
    await answer("Удалено");
    await tgSafe(env, "editMessageText", { chat_id: chatId, message_id: messageId, text: `🗑 Удалено: ${row.name}` });
  } else if (action === "fav") {
    const exists = await env.DB.prepare("SELECT id FROM favorites WHERE name=? AND ROUND(kcal)=ROUND(?)")
      .bind(row.name, row.kcal)
      .first();
    if (!exists) {
      await env.DB.prepare(
        `INSERT INTO favorites (name,grams,kcal,protein,fat,carbs,items,created) VALUES (?,?,?,?,?,?,?,?)`
      )
        .bind(row.name, row.grams, row.kcal, row.protein, row.fat, row.carbs, row.items, nowSec())
        .run();
    }
    await answer(exists ? "Уже в избранном ⭐" : "Добавлено в избранное ⭐");
  } else if (action === "edit") {
    await env.DB.prepare("INSERT OR REPLACE INTO state (key,value,ts) VALUES ('pending_edit',?,?)")
      .bind(String(id), nowSec())
      .run();
    await answer("Напиши исправление");
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "✏️ Напиши, что исправить. Например:\n• «300 г»\n• «это гречка, а не рис»\n• «без масла»\n\nОтмена: /cancel",
    });
  } else {
    await answer();
  }
}

async function handleUpdate(env, update, origin) {
  try {
    if (update.message) await handleMessage(env, update.message, origin);
    else if (update.callback_query) await handleCallback(env, update.callback_query, origin);
  } catch (e) {
    console.error("handleUpdate", e);
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) await tgSafe(env, "sendMessage", { chat_id: chatId, text: `⚠️ Ошибка: ${e.message}` });
  }
}

/* ------------------------------ API для Mini App ------------------------------ */

async function handleApi(request, env, url) {
  if (!env.OWNER_ID) return json({ error: "OWNER_ID не задан" }, 403);
  const user = await verifyInitData(env, request.headers.get("x-telegram-init-data"));
  if (!user) return json({ error: "unauthorized" }, 401);
  if (String(user.id) !== String(env.OWNER_ID)) return json({ error: "forbidden" }, 403);

  const path = url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean);
  const method = request.method;
  const today = localParts(env).date;

  // GET /api/day?date=
  if (path[0] === "day" && method === "GET") {
    let date = url.searchParams.get("date") || today;
    if (!isDate(date)) date = today;
    const rows = await env.DB.prepare("SELECT * FROM meals WHERE date=? ORDER BY ts ASC, id ASC").bind(date).all();
    const [totals, goal, streak] = await Promise.all([dayTotals(env, date), getGoal(env), computeStreak(env, today)]);
    return json({ date, today, goal, totals, ...streak, meals: rows.results.map(rowToMeal) });
  }

  // GET /api/stats?days=7
  if (path[0] === "stats" && method === "GET") {
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
    const from = addDays(today, -(days - 1));
    const rows = await env.DB.prepare(
      `SELECT date, SUM(kcal) kcal, SUM(protein) protein, SUM(fat) fat, SUM(carbs) carbs, COUNT(*) n
       FROM meals WHERE date>=? AND date<=? GROUP BY date`
    )
      .bind(from, today)
      .all();
    const byDate = Object.fromEntries(rows.results.map((r) => [r.date, r]));
    const list = [];
    for (let i = 0; i < days; i++) {
      const d = addDays(from, i);
      const r = byDate[d];
      list.push({
        date: d,
        kcal: r ? Math.round(r.kcal) : 0,
        protein: r ? r1(r.protein) : 0,
        fat: r ? r1(r.fat) : 0,
        carbs: r ? r1(r.carbs) : 0,
        n: r ? r.n : 0,
      });
    }
    const logged = list.filter((d) => d.n > 0);
    const avg = (k) => (logged.length ? Math.round(logged.reduce((a, d) => a + d[k], 0) / logged.length) : 0);
    return json({
      days: list,
      goal: await getGoal(env),
      loggedDays: logged.length,
      avg: { kcal: avg("kcal"), protein: avg("protein"), fat: avg("fat"), carbs: avg("carbs") },
    });
  }

  // PUT /api/goal {kcal}
  if (path[0] === "goal" && method === "PUT") {
    const { kcal } = await request.json();
    const g = Math.round(Number(kcal));
    if (!(g >= 800 && g <= 6000)) return json({ error: "Цель должна быть от 800 до 6000 ккал" }, 400);
    await setGoal(env, g);
    return json({ goal: g });
  }

  // DELETE /api/meal/:id, PATCH /api/meal/:id {factor}
  if (path[0] === "meal" && path[1]) {
    const id = Number(path[1]);
    const row = await getMeal(env, id);
    if (!row) return json({ error: "not found" }, 404);
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM meals WHERE id=?").bind(id).run();
      return json({ ok: true });
    }
    if (method === "PATCH") {
      const { factor } = await request.json();
      const f = Number(factor);
      if (!(f >= 0.1 && f <= 5)) return json({ error: "bad factor" }, 400);
      const m = rowToMeal(row);
      const items = m.items.map((i) => ({
        ...i,
        grams: Math.round(i.grams * f),
        kcal: Math.round(i.kcal * f),
        protein: r1(i.protein * f),
        fat: r1(i.fat * f),
        carbs: r1(i.carbs * f),
      }));
      await updateMeal(env, id, {
        name: m.name,
        grams: Math.round(m.grams * f),
        kcal: Math.round(m.kcal * f),
        protein: r1(m.protein * f),
        fat: r1(m.fat * f),
        carbs: r1(m.carbs * f),
        items,
        note: m.note,
      });
      return json({ ok: true });
    }
  }

  // Избранное
  if (path[0] === "favorites") {
    if (method === "GET" && !path[1]) {
      const rows = await env.DB.prepare("SELECT * FROM favorites ORDER BY id DESC").all();
      return json({
        favorites: rows.results.map((r) => ({
          id: r.id, name: r.name, grams: r.grams, kcal: Math.round(r.kcal),
          protein: r.protein, fat: r.fat, carbs: r.carbs,
        })),
      });
    }
    if (method === "POST" && !path[1]) {
      const { meal_id } = await request.json();
      const row = await getMeal(env, Number(meal_id));
      if (!row) return json({ error: "not found" }, 404);
      const exists = await env.DB.prepare("SELECT id FROM favorites WHERE name=? AND ROUND(kcal)=ROUND(?)")
        .bind(row.name, row.kcal)
        .first();
      if (!exists) {
        await env.DB.prepare(
          `INSERT INTO favorites (name,grams,kcal,protein,fat,carbs,items,created) VALUES (?,?,?,?,?,?,?,?)`
        )
          .bind(row.name, row.grams, row.kcal, row.protein, row.fat, row.carbs, row.items, nowSec())
          .run();
      }
      return json({ ok: true, already: !!exists });
    }
    if (path[1]) {
      const id = Number(path[1]);
      if (method === "DELETE") {
        await env.DB.prepare("DELETE FROM favorites WHERE id=?").bind(id).run();
        return json({ ok: true });
      }
      if (method === "POST" && path[2] === "add") {
        const fav = await env.DB.prepare("SELECT * FROM favorites WHERE id=?").bind(id).first();
        if (!fav) return json({ error: "not found" }, 404);
        let date = null;
        try {
          date = (await request.json()).date;
        } catch {}
        const saved = await saveMeal(
          env,
          {
            name: fav.name, grams: fav.grams, kcal: fav.kcal, protein: fav.protein, fat: fav.fat,
            carbs: fav.carbs, items: fav.items ? JSON.parse(fav.items) : [], note: "",
          },
          { source: "favorite", date: isDate(date) ? date : today }
        );
        return json({ ok: true, id: saved.id });
      }
    }
  }

  return json({ error: "not found" }, 404);
}

/* ------------------------------ настройка вебхука ------------------------------ */

async function handleSetup(env, url) {
  if (!env.SETUP_KEY || url.searchParams.get("key") !== env.SETUP_KEY) return json({ error: "forbidden" }, 403);
  const origin = env.PUBLIC_URL || url.origin;
  const out = {};
  out.webhook = await tg(env, "setWebhook", {
    url: `${origin}/webhook`,
    secret_token: env.SETUP_KEY,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  out.menu_button = await tg(env, "setChatMenuButton", {
    menu_button: { type: "web_app", text: "Дневник", web_app: { url: origin } },
  });
  out.commands = await tg(env, "setMyCommands", {
    commands: [
      { command: "today", description: "Итоги за сегодня" },
      { command: "goal", description: "Дневная цель по калориям" },
      { command: "undo", description: "Удалить последнюю запись" },
      { command: "help", description: "Как пользоваться" },
    ],
  });
  out.origin = origin;
  return json(out);
}

/* ------------------------------ точка входа ------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/setup") return await handleSetup(env, url);

      if (url.pathname === "/webhook" && request.method === "POST") {
        if (!env.SETUP_KEY || request.headers.get("x-telegram-bot-api-secret-token") !== env.SETUP_KEY)
          return new Response("forbidden", { status: 403 });
        const update = await request.json();
        const origin = env.PUBLIC_URL || url.origin;
        ctx.waitUntil(handleUpdate(env, update, origin));
        return new Response("ok");
      }

      if (url.pathname.startsWith("/api/")) return await handleApi(request, env, url);

      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e);
      return json({ error: e.message || String(e) }, 500);
    }
  },
};

/**
 * Світло-бот (Cloudflare Worker) — графіки Прикарпаттяобленерго в Telegram.
 * Для невеликого кола людей: кожен обирає свою підчергу.
 *
 * Меню:
 *   📅 Графік           — графік на сьогодні (і на завтра, якщо вже є)
 *   🔔 Нагадування      — увімкнути/вимкнути нагадування
 *                         за 30 хв до вимкнення і за 30 хв до ввімкнення
 *   👥 Змінити підчергу — обрати іншу підчергу
 *
 * Кожні 5 хв (Cron Trigger) бот перевіряє графік і сам пише,
 * коли з'явився новий графік, він змінився, або час нагадати.
 *
 * Налаштування Worker:
 *   Secret:     TELEGRAM_TOKEN
 *   KV binding: STATE
 *   Cron:       *\/5 * * * *
 * Після деплою один раз відкрий https://<воркер>.workers.dev/setup
 */

// ------------------------------------------------------------- налаштування
const REMIND_BEFORE_OFF = 30;  // хв до вимкнення
const REMIND_BEFORE_ON = 30;   // хв до ввімкнення
const DATA_URL =
  "https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data/Prykarpattiaoblenerho.json";
const STALE_HOURS = 3;
const FAIL_LIMIT = 12;         // ~1 год невдалих перевірок
const TZ = "Europe/Kyiv";
const GROUPS = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"];

const BTN_SCHEDULE = "📅 Графік";
const BTN_REMIND = "🔔 Нагадування";
const BTN_GROUP = "👥 Змінити підчергу";
const MAIN_KB = {
  keyboard: [[{ text: BTN_SCHEDULE }, { text: BTN_REMIND }], [{ text: BTN_GROUP }]],
  resize_keyboard: true,
  is_persistent: true,
};
const GROUP_KB = {
  keyboard: [0, 1, 2, 3].map((r) => GROUPS.slice(r * 3, r * 3 + 3).map((g) => ({ text: g }))),
  resize_keyboard: true,
  one_time_keyboard: true,
};
const WEEKDAYS = ["нд", "пн", "вт", "ср", "чт", "пт", "сб"];
const OFF = { no: [true, true], first: [true, false], second: [false, true] };

// ------------------------------------------------------------- час (Київ)
function kyivParts(ms) {
  const p = {};
  for (const { type, value } of new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms))) p[type] = value;
  return p;
}
const kyivDate = (ms) => { const p = kyivParts(ms); return `${p.year}-${p.month}-${p.day}`; };
const kyivHHMM = (ms) => { const p = kyivParts(ms); return `${p.hour}:${p.minute}`; };

function offsetMin(ms) {
  const p = kyivParts(ms);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

/** "2026-12-08" + 990 хв → мітка часу (ms) за київським часом */
function toMs(dateIso, minutes) {
  const [y, m, d] = dateIso.split("-").map(Number);
  const naive = Date.UTC(y, m - 1, d) + minutes * 60000;
  const ms = naive - offsetMin(naive) * 60000;
  return naive - offsetMin(ms) * 60000; // уточнення біля переходу на літній/зимовий час
}

const addDays = (dateIso, n) => {
  const [y, m, d] = dateIso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const hhmmEnd = (dateIso, min) => (min === 1440 ? "24:00" : kyivHHMM(toMs(dateIso, min)));

function dayLabel(dateIso, todayIso) {
  const [y, m, d] = dateIso.split("-").map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const base = `${wd}, ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}`;
  if (dateIso === todayIso) return `Сьогодні (${base})`;
  if (dateIso === addDays(todayIso, 1)) return `Завтра (${base})`;
  return base;
}

// ------------------------------------------------------------- дані
function merge(list) {
  const out = [];
  for (const [s, e] of [...list].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** {"2.1": {"2026-12-08": {off: [[хв, хв]...], maybe: [...]}}} */
function parseAll(data) {
  const res = {};
  for (const [ts, groups] of Object.entries(data?.fact?.data ?? {})) {
    const dateIso = kyivDate(Number(ts) * 1000);
    for (const [key, hours] of Object.entries(groups)) {
      const group = key.replace(/^GPV/, "");
      const off = [], maybe = [];
      for (const [hour, value] of Object.entries(hours)) {
        const start = (Number(hour) - 1) * 60;
        if (OFF[value]) {
          const [first, second] = OFF[value];
          if (first) off.push([start, start + 30]);
          if (second) off.push([start + 30, start + 60]);
        } else if (value === "maybe") {
          maybe.push([start, start + 60]);
        }
      }
      (res[group] ??= {})[dateIso] = { off: merge(off), maybe: merge(maybe) };
    }
  }
  return res;
}

/** Усі відключення [початок, кінець] у ms, склеєні через північ */
function outages(days = {}) {
  const res = [];
  for (const dateIso of Object.keys(days).sort()) {
    for (const [s, e] of days[dateIso].off) {
      const a = toMs(dateIso, s), b = toMs(dateIso, e);
      const last = res[res.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else res.push([a, b]);
    }
  }
  return res;
}

async function fetchData() {
  const r = await fetch(DATA_URL, { headers: { "User-Agent": "svitlo-bot" }, cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function formatDay(group, dateIso, day, todayIso, title = "📅 Графік") {
  const lines = [`<b>${title}: ${dayLabel(dateIso, todayIso)}</b>`, `Підчерга ${group}`];
  if (day.off.length) {
    let total = 0;
    for (const [s, e] of day.off) {
      lines.push(`🌑 ${kyivHHMM(toMs(dateIso, s))} – ${hhmmEnd(dateIso, e)}`);
      total += e - s;
    }
    const h = Math.floor(total / 60), m = total % 60;
    lines.push(`Разом без світла: ${h} год${m ? ` ${m} хв` : ""}`);
  } else {
    lines.push("✅ Відключень немає");
  }
  for (const [s, e] of day.maybe) lines.push(`🌗 можливе: ${kyivHHMM(toMs(dateIso, s))} – ${hhmmEnd(dateIso, e)}`);
  return lines.join("\n");
}

function scheduleText(group, days = {}, now) {
  const todayIso = kyivDate(now);
  const parts = [days[todayIso] ? formatDay(group, todayIso, days[todayIso], todayIso)
    : `Графіка на сьогодні для підчерги ${group} поки немає.`];
  const tomorrow = addDays(todayIso, 1);
  if (days[tomorrow]) parts.push(formatDay(group, tomorrow, days[tomorrow], todayIso));
  const next = outages(days).find(([, b]) => b > now);
  if (next) {
    const [a, b] = next;
    parts.push(a <= now
      ? `⚫️ Зараз світла немає, має з'явитися о ${kyivHHMM(b)}`
      : `🟢 Зараз світло є. Наступне вимкнення о ${kyivHHMM(a)}${kyivDate(a) !== todayIso ? " (завтра)" : ""}`);
  } else if (days[todayIso]) {
    parts.push("🟢 Зараз світло є, найближчих вимкнень за графіком немає.");
  }
  return parts.join("\n\n");
}

const fingerprint = (day) => JSON.stringify([day.off, day.maybe]);

// ------------------------------------------------------------- Telegram
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

const send = (env, chatId, text, kb = MAIN_KB) =>
  tg(env, "sendMessage", {
    chat_id: chatId, text, parse_mode: "HTML",
    disable_web_page_preview: true, reply_markup: kb,
  });

/** Секрет вебхука — похідний від токена, окремо задавати не треба */
async function webhookSecret(env) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("svitlo:" + env.TELEGRAM_TOKEN));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

// ------------------------------------------------------------- сховище (KV)
const getJSON = async (env, key, fallback) => {
  const raw = await env.STATE.get(key);
  return raw ? JSON.parse(raw) : fallback;
};
const putJSON = (env, key, v) => env.STATE.put(key, JSON.stringify(v));
const getUsers = (env) => getJSON(env, "users", {}); // {chatId: {group, remind, name}}
const newState = () => ({ days: {}, sent: [], first_run: true, stale_warned: false, fails: 0 });

// ------------------------------------------------------------- повідомлення від людей
async function handleMessage(env, msg) {
  const chatId = String(msg.chat?.id ?? "");
  if (!chatId || msg.chat?.type !== "private") return;
  const text = (msg.text || "").trim();
  const users = await getUsers(env);
  const user = users[chatId];
  const now = Date.now();

  // вибір підчерги
  if (GROUPS.includes(text)) {
    const firstTime = !user;
    users[chatId] = { group: text, remind: user?.remind ?? true, name: msg.chat.first_name || "" };
    await putJSON(env, "users", users);
    let sched = "";
    try { sched = "\n\n" + scheduleText(text, parseAll(await fetchData())[text], now); } catch {}
    return send(env, chatId,
      (firstTime
        ? `Готово, твоя підчерга — <b>${text}</b> ✅\n\n` +
          `${BTN_SCHEDULE} — графік на сьогодні\n` +
          `${BTN_REMIND} — нагадування за ${REMIND_BEFORE_OFF} хв до вимкнення і ввімкнення (зараз увімкнено)\n` +
          `${BTN_GROUP} — якщо переїдеш\n\nПро новий або змінений графік напишу сам.`
        : `Підчергу змінено на <b>${text}</b> ✅`) + sched);
  }

  if (!user || text === BTN_GROUP || text === "/group") {
    return send(env, chatId,
      (user ? "" : "Привіт! Я надсилаю графіки відключень Прикарпаттяобленерго.\n\n") +
      "Обери свою підчергу 👇\n(дізнатися її можна на svitlo.oe.if.ua за адресою)", GROUP_KB);
  }

  if (text === BTN_SCHEDULE || text === "/schedule") {
    try {
      return send(env, chatId, scheduleText(user.group, parseAll(await fetchData())[user.group], now));
    } catch {
      return send(env, chatId, "⚠️ Не вдалося отримати графік. Спробуй за хвилину або глянь на svitlo.oe.if.ua");
    }
  }

  if (text === BTN_REMIND || text === "/remind") {
    user.remind = !user.remind;
    await putJSON(env, "users", users);
    return send(env, chatId, user.remind
      ? `🔔 <b>Нагадування увімкнено</b>\nНапишу за ${REMIND_BEFORE_OFF} хв до вимкнення і за ${REMIND_BEFORE_ON} хв до ввімкнення світла.\n\nНатисни «${BTN_REMIND}» ще раз, щоб вимкнути.`
      : `🔕 <b>Нагадування вимкнено</b>\nПро новий або змінений графік усе одно повідомлю.\n\nНатисни «${BTN_REMIND}» ще раз, щоб увімкнути.`);
  }

  if (text === "/stop") {
    delete users[chatId];
    await putJSON(env, "users", users);
    return send(env, chatId, "Добре, більше не пишу. Щоб повернутися — натисни /start", { remove_keyboard: true });
  }

  return send(env, chatId,
    `Твоя підчерга — <b>${user.group}</b>, нагадування ${user.remind ? "увімкнено" : "вимкнено"}.\nКористуйся кнопками внизу 👇`);
}

// ------------------------------------------------------------- перевірка за розкладом
export async function check(env, now = Date.now(), dataOverride = null) {
  const state = await getJSON(env, "state", newState());
  const users = await getUsers(env);
  const before = JSON.stringify(state);
  const outbox = []; // [chatId, text]
  const everyone = (text) => Object.keys(users).forEach((id) => outbox.push([id, text]));

  let data;
  try {
    data = dataOverride ?? (await fetchData());
  } catch {
    state.fails = (state.fails || 0) + 1;
    if (state.fails === FAIL_LIMIT) everyone("⚠️ Уже близько години не можу отримати графік. Перевір вручну на svitlo.oe.if.ua");
    await putJSON(env, "state", state);
    await deliver(env, outbox, users);
    return outbox;
  }
  if ((state.fails || 0) >= FAIL_LIMIT) everyone("✅ Зв'язок з даними відновлено.");
  state.fails = 0;

  const all = parseAll(data);
  const todayIso = kyivDate(now);
  const sent = new Set(state.sent);

  for (const [group, days] of Object.entries(all)) {
    const members = Object.entries(users).filter(([, u]) => u.group === group);

    // 1) новий / змінений графік — відстежуємо всі підчерги, щоб не було сюрпризів при зміні
    const known = (state.days[group] ??= {});
    for (const dateIso of Object.keys(days).sort()) {
      if (dateIso < todayIso) continue;
      const fp = fingerprint(days[dateIso]);
      if (known[dateIso] !== fp) {
        const title = known[dateIso] === undefined ? "📅 Графік" : "🔄 Графік змінено";
        known[dateIso] = fp;
        if (!state.first_run) {
          const text = formatDay(group, dateIso, days[dateIso], todayIso, title);
          members.forEach(([id]) => outbox.push([id, text]));
        }
      }
    }

    // 2) нагадування
    for (const [a, b] of outages(days)) {
      const toOff = (a - now) / 60000, toOn = (b - now) / 60000;
      const kOff = `${group}|off|${a}`, kOn = `${group}|on|${b}`;
      if (toOff > -5 && toOff <= REMIND_BEFORE_OFF && !sent.has(kOff)) {
        sent.add(kOff);
        if (!state.first_run) {
          const text = `⚡️ <b>Світло вимкнуть ${toOff >= 1 ? `через ${Math.round(toOff)} хв` : "зараз"}</b> — о ${kyivHHMM(a)}\nМає повернутися о ${kyivHHMM(b)}`;
          members.filter(([, u]) => u.remind).forEach(([id]) => outbox.push([id, text]));
        }
      }
      if (toOn > -5 && toOn <= REMIND_BEFORE_ON && !sent.has(kOn)) {
        sent.add(kOn);
        if (!state.first_run) {
          const text = `💡 <b>Світло ввімкнуть ${toOn >= 1 ? `через ${Math.round(toOn)} хв` : "зараз"}</b> — о ${kyivHHMM(b)}`;
          members.filter(([, u]) => u.remind).forEach(([id]) => outbox.push([id, text]));
        }
      }
    }
  }

  // 3) дані «застигли»?
  if (data.lastUpdated) {
    const ageH = (now - Date.parse(data.lastUpdated)) / 3600000;
    if (ageH > STALE_HOURS && !state.stale_warned) {
      everyone(`⚠️ Дані не оновлювалися вже ${Math.floor(ageH)} год. Перевір графік на svitlo.oe.if.ua`);
      state.stale_warned = true;
    } else if (ageH <= STALE_HOURS) state.stale_warned = false;
  }

  // прибирання
  const cutoff = now - 2 * 86400000;
  const cutoffDate = addDays(todayIso, -2);
  state.sent = [...sent].filter((k) => Number(k.split("|")[2]) > cutoff);
  for (const g of Object.keys(state.days)) {
    state.days[g] = Object.fromEntries(Object.entries(state.days[g]).filter(([d]) => d >= cutoffDate));
  }
  state.first_run = false;
  if (JSON.stringify(state) !== before) await putJSON(env, "state", state); // KV-записи лише при змінах

  await deliver(env, outbox, users);
  return outbox;
}

async function deliver(env, outbox, users) {
  let removed = false;
  for (const [id, text] of outbox) {
    const r = await send(env, id, text);
    if (r?.error_code === 403) { delete users[id]; removed = true; } // людина заблокувала бота
  }
  if (removed) await putJSON(env, "users", users);
}

// ------------------------------------------------------------- входи
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Одноразове налаштування: вебхук, меню команд, стартовий знімок графіка
    if (url.pathname === "/setup") {
      const hook = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: await webhookSecret(env),
        allowed_updates: ["message"],
        drop_pending_updates: true,
      });
      await tg(env, "setMyCommands", {
        commands: [
          { command: "schedule", description: "Графік на сьогодні" },
          { command: "remind", description: "Увімкнути/вимкнути нагадування" },
          { command: "group", description: "Змінити підчергу" },
          { command: "stop", description: "Відписатися" },
        ],
      });
      let checked;
      try { await check(env); checked = "Графік: OK"; } catch (e) { checked = `Графік: ${e.message}`; }
      const users = await getUsers(env);
      return new Response(
        `Webhook: ${hook.ok ? "OK" : JSON.stringify(hook)}\n${checked}\nКористувачів: ${Object.keys(users).length}\n\nВідкрий бота в Telegram і натисни /start`,
        { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await webhookSecret(env))) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      if (update.message) await handleMessage(env, update.message);
      return new Response("ok");
    }

    return new Response("Світло-бот працює ⚡️", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(check(env));
  },
};

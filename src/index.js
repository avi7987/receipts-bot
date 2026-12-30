// =====================================================================
//  index.js — נקודת הכניסה של בוט הקבלות.
//
//  המסלול של כל קבלה:
//    תמונה בקבוצה → הורדה → בדיקת כפילות → קריאה ב-AI →
//    שמירת התמונה → שורה ב-Google Sheets → תגובה בקבוצה.
//
//  אם שלב נכשל, הבוט אומר את זה בקבוצה בעברית פשוטה. הוא אף פעם
//  לא שותק ואף פעם לא ממציא נתון שלא הופיע בקבלה.
// =====================================================================
import 'dotenv/config';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  createSession, downloadReceipt, downloadReceiptById,
  msgIdOf, updateOrReply, scanGroupMedia, sendToGroup,
} from './wa.js';
import { readReceipt, visionAvailable } from './vision.js';
import { appendRow, rowFrom, sheetUrl, sheetsConfigured, stampChecked, findRow, pendingSummary, updateRowFields, pendingRows, markDone } from './sheets.js';
import { saveReceipt, storageMode, saveForServing, resolveServed, servingConfigured } from './storage.js';

import { fileMeta, openFile } from './drive.js';
import { Readable } from 'stream';
import * as ledger from './ledger.js';
import { buildBookmarklet } from './bookmarklet.js';
import {
  receiptMessage, notReceiptMessage, errorMessage, heDate, money,
  followUpSteps, stepQuestion, answerSavedMessage, parseYesNo, carNumber,
} from './format.js';

const STARTED_AT = Date.now();
const PORT = process.env.PORT || 3100;
const GROUP_ID = (process.env.RECEIPTS_GROUP_ID || '').trim();
const ONLY_FROM_ME = String(process.env.ONLY_FROM_ME ?? 'true') === 'true';
// כמה אחורה מותר לקלוט קבלות שנשלחו בזמן שהבוט היה כבוי
const CATCHUP_HOURS = Number(process.env.CATCHUP_HOURS || 24);

let processed = 0;
let failed = 0;

// ── טיפול בקבלה שהגיעה כאירוע ───────────────────────────────────────
async function onReceipt(session, msg) {
  const msgId = msgIdOf(msg) || null;

  // הודעות ישנות מדי (סנכרון היסטוריה של וואטסאפ) — לא נוגעים
  const ageHours = msg.timestamp ? (Date.now() - msg.timestamp * 1000) / 3600e3 : 0;
  if (ageHours > CATCHUP_HOURS) return;

  return handleReceipt(session, {
    msgId,
    caption: cleanCaption(msg.body),
    kind: msg.type,
    replyTo: msg,
    download: () => downloadReceipt(msg),
  });
}

// ── הליבה: אותו טיפול, בין אם ההודעה הגיעה כאירוע ובין אם בסריקה ────
async function handleReceipt(session, job) {
  const { msgId, caption, kind, replyTo } = job;
  const say = (text) => (replyTo ? session.reply(replyTo, text) : sendToGroup(session, text));

  //  התוצאה הסופית. כשאין הודעה מקורית להשיב לה — למשל קבלה שנמצאה
  //  בסריקה או בניסיון חוזר — שולחים לקבוצה. בלי זה `reply` על null
  //  נכשל, השגיאה נבלעת, והמשתמש לא מקבל דבר: בדיוק הכשל השקט
  //  שבאנו לחסל.
  const ackRef = { msg: null };
  const finish = (text) => ((ackRef.msg || replyTo)
    ? updateOrReply(session, ackRef.msg, replyTo, text)
    : sendToGroup(session, text));

  // רשומה שנסגרה — טופלה עד הסוף, אין מה לעשות איתה שוב.
  // רשומה פתוחה (נכשלה או ממתינה) כן נכנסת שוב, וזה כל העניין.
  if (ledger.settled(msgId)) return;

  //  ניסיון חוזר לא מדווח שוב על אותו כישלון. ההודעה הראשונה נשלחה
  //  כבר, ודיווח על מה שתקוע מגיע בנפרד — אחרת כל ניסיון מייצר
  //  עוד הודעה בקבוצה.
  const retryOfFailure = (ledger.get(msgId)?.attempts || 0) > 0;
  if (retryOfFailure) job.quiet = true;
  ledger.noticed(msgId, { chat: job.chat || session.groupId || null, at: job.at || null });

  // ── הורדה ──
  let media;
  try {
    media = await job.download();
  } catch (e) {
    if (e.message === 'too-large') {
      // קובץ גדול מדי לא יקטן מעצמו — אין טעם לנסות שוב
      ledger.failed(msgId, 'הקובץ גדול מדי', { retryable: false });
      await say(errorMessage('too-large'));
      return;
    }
    // הורדה יכולה להיכשל זמנית (רשת, מדיה שעוד לא סונכרנה) — שווה ניסיון נוסף
    ledger.failed(msgId, `הורדה נכשלה: ${short(e.message)}`);
    throw e;
  }
  if (!media) {
    // סטיקר, וידאו, קובץ וורד וכו' — פשוט לא בשבילנו
    ledger.mark(msgId, ledger.NOT_RECEIPT, { reason: 'לא תמונה ולא PDF' });
    if (kind === 'document') await say(errorMessage('unsupported'));
    return;
  }

  const hash = ledger.hashOf(media.base64);

  await react(replyTo, '⏳');

  // אישור מיידי — כדי שתדע שהקבלה נתפסה ולא נעלמה.
  // ההודעה הזו תתעדכן בהמשך לתוצאה הסופית, כך שלא נשארות שתי הודעות.
  //
  // בניסיון חוזר לא מודיעים שוב "קיבלתי" — ההודעה הזו כבר נשלחה
  // בפעם הראשונה, וארבעה ניסיונות היו מייצרים ארבע הודעות זהות.
  // רק התוצאה הסופית תישלח.
  ackRef.msg = job.quiet ? null : await say('⏳ *קיבלתי קבלה* — קורא אותה...');

  // ── קריאה ב-AI ──
  let data;
  try {
    data = await readReceipt(media.base64, media.mimetype, caption);
  } catch (e) {
    failed++;
    await react(replyTo, '❌');
    //  כאן היה הבאג המסוכן ביותר: כישלון קריאה סימן את ההודעה
    //  כמטופלת לתמיד. מכסת AI שנגמרה, נפילת רשת או תקלה רגעית —
    //  והקבלה נעלמה בלי שאיש ידע. עכשיו היא נשארת פתוחה ותנוסה שוב.
    ledger.failed(msgId, short(e.message) || 'קריאת הקבלה נכשלה', { extra: { hash } });
    const why = e.message === 'missing-gemini-key' ? 'missing-gemini-key' : 'read-failed';
    console.error('קריאת הקבלה נכשלה:', e.message || e);
    if (!retryOfFailure) await finish(errorMessage(why, why === 'read-failed' ? short(e.message) : null));
    return;
  }

  if (!data.is_receipt) {
    await react(replyTo, '🤷');
    ledger.mark(msgId, ledger.NOT_RECEIPT, { hash, reason: data.not_receipt_reason || 'לא נראית כמו קבלה' });
    await finish(notReceiptMessage(data.not_receipt_reason));
    return;
  }

  // ── כפילות: נקבעת מול הגיליון בלבד ──
  //
  //  מכוון: לא שואלים את הזיכרון המקומי. הוא לא יודע שמחקת שורה,
  //  וזה בדיוק מה שגרם לבוט לסרב לקלוט קבלה שכבר לא הייתה בטבלה.
  //  הגיליון הוא מקור האמת היחיד — ולכן קוראים את הקבלה קודם, ורק
  //  אז בודקים. זה עולה קריאת AI אחת מיותרת בכפילות אמיתית, וזה
  //  מחיר זול בהרבה מהתנהגות שאי אפשר לעקוף.
  const key = { doc_number: data.doc_number, date: data.date, total: data.total_with_tip };
  let existing = null;
  try {
    existing = await findRow(key);
  } catch (e) {
    // בספק לא חוסמים — שורה חסרה עדיפה על מבוי סתום
    console.error('בדיקת כפילות נכשלה, ממשיך:', e.message || e);
  }
  if (existing) {
    ledger.mark(msgId, ledger.DUPLICATE, { hash, row: existing, label: labelOf(data) });
    await react(replyTo, '♻️');
    await finish(errorMessage('duplicate', labelOf(data), existing));
    console.log(`♻️  ${data.vendor || '?'} כבר קיימת בשורה ${existing}`);
    return;
  }

  // ── שמירת התמונה (לא קריטי — לא מפיל את התהליך) ──
  const link = await saveReceipt(media.base64, media.mimetype, {
    date: data.date, vendor: data.vendor, total: data.total, id: msgId,
  });

  // ── עותק להגשה, כדי שתוכל למשוך את הקובץ מהשורה בגיליון ──
  const served = saveForServing(media.base64, media.mimetype, receiptFileName(data, media.mimetype));

  // ── שורה בגיליון ──
  let row = null;
  try {
    row = await appendRow(rowFrom(data, served?.url || null));
  } catch (e) {
    failed++;
    await react(replyTo, '❌');
    console.error('כתיבה לגיליון נכשלה:', e.message || e);
    const why = e.message === 'sheets-not-configured' ? 'sheets-not-configured' : 'sheet-failed';
    // נשארת פתוחה: התמונה כבר נשמרה, וברגע שהגיליון יחזור היא תיכנס לבד
    ledger.failed(msgId, short(e.message) || 'כתיבה לגיליון נכשלה', { extra: { hash, label: labelOf(data) } });
    if (!retryOfFailure) await finish(errorMessage(why, why === 'sheet-failed' ? short(e.message) : null));
    return;
  }

  // ── סיום ──
  processed++;
  ledger.mark(msgId, ledger.DONE, {
    hash,
    row,
    label: labelOf(data),
  });
  // המאזן אחרי הקבלה הזו — נכשל בשקט, לא מעכב את התשובה
  const balance = await pendingSummary();

  await react(replyTo, '✅');
  await finish(receiptMessage(data, { row, sheetUrl: sheetUrl(row), balance }));

  console.log(`🧾 ${data.vendor || '?'} · ${data.date || '?'} · ${data.total_with_tip ?? '?'} ${data.currency} → שורה ${row ?? '?'}`);

  // שאלת המשך לקטגוריות שדורשות פרטים שאין על הקבלה
  await askFollowUp(session, replyTo, data, row);
}

// ── שאלת המשך על קבלה ───────────────────────────────────────────────
//
//  קבלת אוכל דורשת שמות סועדים, קבלת חניה דורשת שם לקוח — ואת שניהם
//  אי אפשר לקרוא מהתמונה. שואלים מיד, כשאתה עוד זוכר, ושומרים את
//  התשובה לשורה. אם לא תענה — התא נשאר ריק והכלי ימלא TBD.
let awaiting = null;   // { row, category, guests, steps, answers, at }

//  השאלה נשאלת מתי שהקבלה נקלטת — לפעמים באמצע הלילה, כשהסורק
//  מוצא אותה. תשובה שמגיעה בבוקר חייבת להתקבל. חלון של 90 דקות
//  זרק תשובה שניתנה תשע שעות אחרי השאלה, בלי לומר דבר.
const ANSWER_WINDOW_MIN = Number(process.env.ANSWER_WINDOW_MIN || 7 * 24 * 60);

//  ומכיוון שהשאלה יכולה להמתין ימים — היא נשמרת לדיסק. קודם היא
//  ישבה בזיכרון בלבד, וכל פריסה או אתחול מחקו אותה בשקט.
const AWAITING_FILE = path.join(
  path.dirname(path.resolve(process.env.STATE_PATH || './.state/processed.json')),
  'awaiting.json',
);

function saveAwaiting() {
  try {
    if (!awaiting) { fs.rmSync(AWAITING_FILE, { force: true }); return; }
    const { replyTo, ...rest } = awaiting;   // אובייקט ההודעה אינו ניתן לשמירה
    fs.mkdirSync(path.dirname(AWAITING_FILE), { recursive: true });
    fs.writeFileSync(AWAITING_FILE, JSON.stringify(rest));
  } catch (e) {
    console.error('⚠️  שמירת השאלה הפתוחה נכשלה:', e.message || e);
  }
}

function loadAwaiting() {
  try {
    const j = JSON.parse(fs.readFileSync(AWAITING_FILE, 'utf8'));
    if (j?.row && Array.isArray(j.steps) && j.steps.length) {
      awaiting = j;
      console.log(`❓ שאלה פתוחה משוחזרת: ${j.steps[0]} על שורה ${j.row}`);
    }
  } catch { /* אין שאלה פתוחה */ }
}

async function askFollowUp(session, replyTo, data, row) {
  const steps = followUpSteps(data.category);
  if (!steps.length) return;

  awaiting = {
    row,
    category: data.category,
    guests: data.guests,
    steps,
    answers: {},
    at: Date.now(),
    replyTo,
  };
  saveAwaiting();
  await ask(session, replyTo, awaiting);
}

async function ask(session, replyTo, ctx) {
  const q = stepQuestion(ctx.steps[0], ctx.category, ctx.guests);
  if (!q) {
    console.error(`⚠️  אין שאלה מוגדרת לשלב "${ctx.steps[0]}" (${ctx.category}) — שורה ${ctx.row}`);
    return;
  }

  //  שליחת השאלה לא תועדה בכלל, ולכן כששאלה לא הגיעה לא היה שום
  //  עקבות לחפש. עכשיו רואים גם שנשלחה וגם כשנכשלה.
  const sent = await (replyTo ? session.reply(replyTo, q) : sendToGroup(session, q));
  if (sent) {
    console.log(`❓ נשאלה שאלה (${ctx.steps[0]}) על שורה ${ctx.row}`);
  } else {
    console.error(`⚠️  שליחת השאלה (${ctx.steps[0]}) על שורה ${ctx.row} נכשלה — מצב החיבור: ${session.state}`);
  }
  ctx.at = Date.now();     // כל שאלה מאריכה את החלון
}

/** טקסט שנכתב בקבוצה — נחשב תשובה רק אם יש שאלה פתוחה */
async function onText(session, msg, text) {
  if (!awaiting) return;

  //  תשובה שאיחרה לא נבלעת בשקט. קודם היא נזרקה בלי מילה, והמשתמש
  //  נשאר לחשוב שהוא ענה והבוט התעלם.
  if ((Date.now() - awaiting.at) / 60000 > ANSWER_WINDOW_MIN) {
    const old = awaiting;
    awaiting = null;
    saveAwaiting();
    await session.reply(msg, `⌛ השאלה על שורה ${old.row} כבר לא פתוחה. אפשר להשלים את החסר ישירות בגיליון.`);
    return;
  }

  const answer = text.trim().slice(0, 300);
  if (!answer) return;

  const ctx = awaiting;
  const step = ctx.steps.shift();          // צורכים את השאלה מיד

  // "רכב חלופי?" מסתעף: כן → שואלים מספר. לא → מסיימים.
  if (step === 'isAltCar') {
    const yes = parseYesNo(answer);
    if (yes === null) {
      ctx.steps.unshift(step);             // לא הבנו — שואלים שוב
      await session.reply(msg, '🤔 לא הבנתי. ענה *כן* או *לא*.');
      ctx.at = Date.now();
      awaiting = ctx;
      saveAwaiting();
      return;
    }
    ctx.answers.isAltCar = yes;

    if (yes) {
      // אולי המספר כבר בהודעה ("כן 33140703") — אז אין מה לשאול
      const inline = carNumber(answer);
      if (inline) ctx.answers.altCar = inline;
      else ctx.steps.unshift('altCarNumber');
    }
  } else if (step === 'altCarNumber') {
    const num = carNumber(answer);
    if (!num) {
      ctx.steps.unshift(step);
      await session.reply(msg, '🔢 צריך 7 או 8 ספרות. נסה שוב.');
      ctx.at = Date.now();
      awaiting = ctx;
      saveAwaiting();
      return;
    }
    ctx.answers.altCar = num;
  } else {
    ctx.answers[step] = answer;
  }

  // עוד שאלה בתור — שואלים ולא כותבים עדיין
  if (ctx.steps.length) {
    awaiting = ctx;
    saveAwaiting();
    await ask(session, msg, ctx);
    return;
  }

  awaiting = null;
  saveAwaiting();

  // אם לא זוהה מספר סועדים בקבלה — סופרים מהשמות שכתבת
  let guests = ctx.guests;
  if (ctx.category === 'מסעדה' && !guests && ctx.answers.guestNames) {
    const names = ctx.answers.guestNames.split(/[,;،]|\sו-|\band\b/).map((s) => s.trim()).filter(Boolean);
    if (names.length) guests = Math.min(names.length, 50);
  }

  try {
    await updateRowFields(ctx.row, {
      customer: ctx.answers.customer,
      guestNames: ctx.answers.guestNames,
      altCar: ctx.answers.isAltCar === false ? '' : ctx.answers.altCar,
      guests,
    });
    await session.reply(msg, answerSavedMessage(ctx.answers, guests, ctx.row));
    console.log(`📝 שורה ${ctx.row}: ${JSON.stringify(ctx.answers)}${guests ? ` (${guests})` : ''}`);
  } catch (e) {
    console.error('שמירת התשובה נכשלה:', e.message || e);
    await session.reply(msg, '😕 לא הצלחתי לשמור את התשובה. אפשר למלא ידנית בטבלה.');
  }
}

// הכיתוב של תמונה מכיל לפעמים תמונה ממוזערת בקידוד base64 במקום טקסט.
// זה לא כיתוב — ואסור לשלוח את זה ל-AI כאילו זו הערה של המשתמש.
function cleanCaption(body) {
  const s = String(body || '').trim();
  if (!s) return null;
  if (s.length > 400) return null;
  if (/^\/9j\/|^iVBORw0|^data:image\//i.test(s)) return null;   // JPEG / PNG / data-URI
  if (/^[A-Za-z0-9+/=\s]{120,}$/.test(s)) return null;          // גוש base64 כללי
  return s;
}

// שם קובץ קריא, כדי שגם אחרי שלוש הורדות תדע איזה קובץ זה מה:
// 2026-08-19_קפה-גרציאני_60.jpg
function receiptFileName(d, mimetype) {
  const ext = String(mimetype).includes('pdf') ? 'pdf'
    : String(mimetype).includes('png') ? 'png' : 'jpg';
  const parts = [
    d.date || new Date().toISOString().slice(0, 10),
    d.vendor ? d.vendor.trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) : null,
    d.total_with_tip !== null && d.total_with_tip !== undefined ? String(d.total_with_tip) : null,
  ].filter(Boolean);
  return `${parts.join('_')}.${ext}`;
}

// תיאור קצר לזיהוי כפילות: "רמי לוי, 87.40 ₪, 4.8.2026"
function labelOf(d) {
  return [d.vendor, money(d.total_with_tip, d.currency), heDate(d.date)].filter(Boolean).join(', ');
}


// אימוג'י על ההודעה — נחמד שיהיה, לא נורא אם לא.
// בקבלה שנמצאה בסריקה אין לנו אובייקט הודעה, ואז פשוט מדלגים.
async function react(msg, emoji) {
  if (!msg) return;
  try { await msg.react(emoji); } catch { /* גרסאות מסוימות לא תומכות */ }
}

// ── הסורק ───────────────────────────────────────────────────────────
//
//  וואטסאפ לא תמיד שולחת אירוע על תמונה שנשלחה לקבוצה — נתקלנו בזה
//  בפועל: הטקסט הגיע והתמונות לא. אז אחת לדקה סורקים את הקבוצה
//  ומטפלים בכל מדיה שטרם עובדה. האירועים נשארים המסלול המהיר,
//  והסריקה היא רשת הביטחון.
async function pollGroup(session) {
  if (session.state !== 'ready' || !session.groupId) return;

  const items = await scanGroupMedia(session.client, session.groupId, 15);
  if (!items.length) return;

  const now = Date.now();
  const fresh = items.filter((x) => {
    const e = ledger.get(x.id);
    if (e && ledger.isSettled(e.status)) return false;
    //  מכבדים את לוח הזמנים של הניסיון החוזר. בלי זה הסורק רץ כל
    //  דקה ומנסה מחדש בלי קשר להשהיה שהיומן קבע — מה שגרם ל-150
    //  ניסיונות בשלוש שעות, שרף את מכסת ה-AI היומית, והציף את
    //  הקבוצה בהודעות שגיאה.
    if (e?.retryAt && e.retryAt > now) return false;
    const ageHours = x.t ? (Date.now() - x.t * 1000) / 3600e3 : 0;
    return ageHours <= CATCHUP_HOURS;
  });

  if (!fresh.length) return;
  console.log(`🔍 הסריקה מצאה ${fresh.length} פריטים שטרם טופלו (מתוך ${items.length} בקבוצה)`);

  // מהישן לחדש, כדי שהשורות בגיליון יישמרו בסדר כרונולוגי
  for (const item of fresh.reverse()) {
    try {
      await handleReceipt(session, {
        msgId: item.id,
        caption: item.caption,
        kind: item.type,
        replyTo: null,                  // אין אובייקט הודעה — נשלח הודעה רגילה לקבוצה
        download: () => downloadReceiptById(session.client, item.id),
      });
    } catch (e) {
      console.error('הסריקה נכשלה על פריט:', e.message || e);
    }
  }
}

// ── ניסיון חוזר על מה שנכשל ─────────────────────────────────────────
//
//  קבלה שנפלה על מכסת AI שנגמרה או על נפילת רשת אינה אבודה — היא
//  שוכבת ביומן עם זמן לניסיון הבא. כאן היא נאספת ומטופלת שוב.
async function retryOpen(session) {
  if (session.state !== 'ready') return;

  const due = ledger.dueForRetry().filter((e) => e.status === ledger.FAILED);
  if (!due.length) return;

  console.log(`♻️  ${due.length} קבלות ממתינות לניסיון חוזר`);
  for (const entry of due) {
    try {
      await handleReceipt(session, {
        msgId: entry.id,
        caption: null,
        kind: 'image',
        replyTo: null,
        chat: entry.chat,
        at: entry.at,
        quiet: true,
        download: () => downloadReceiptById(session.client, entry.id),
      });
    } catch (e) {
      console.error(`ניסיון חוזר נכשל (${entry.id}):`, e.message || e);
    }
  }
}

// ── דיווח על מה שתקוע ───────────────────────────────────────────────
//
//  זו כל המטרה: קבלה שלא נקלטה לא תישאר בשקט. מדווחים רק כשמשהו
//  משתנה — אחרת הבוט היה חוזר על אותה תלונה כל דקה.
let lastOpenReport = '';

async function reportOpen(session) {
  if (session.state !== 'ready') return;

  const openOnes = ledger.open();
  //  בלי מספר הניסיונות: הוא גדל בכל ניסיון חוזר, וכך כל ניסיון
  //  היה נחשב "שינוי מצב" ומייצר עוד הודעה על אותה קבלה תקועה.
  const fingerprint = openOnes.map((e) => `${e.id}:${e.status}`).sort().join('|');
  if (fingerprint === lastOpenReport) return;
  lastOpenReport = fingerprint;

  if (!openOnes.length) return;

  //  מדווחים רק על מה שכבר ניסינו כמה פעמים. קבלה שנכשלה לפני דקה
  //  ותנוסה שוב בעוד דקה לא צריכה להקפיץ הודעה.
  const stuck = openOnes.filter((e) => (e.attempts || 0) >= 3);
  if (!stuck.length) return;

  const lines = ['⚠️ *קבלות שלא נקלטו*', ''];
  for (const e of stuck.slice(0, 10)) {
    const when = e.at ? heDate(new Date(e.at * 1000).toISOString().slice(0, 10)) : '';
    lines.push(`• ${e.label || 'קבלה'}${when ? ` (${when})` : ''} — ${e.reason || 'סיבה לא ידועה'}`);
  }
  lines.push('');
  lines.push('_אני ממשיך לנסות. אם זה לא נפתר — שלח אותן שוב._');

  try { await sendToGroup(session, lines.join('\n')); } catch { /* לא קריטי */ }
}

// חותמת זמן על שורות שסימנת בגיליון
async function pollStamps() {
  try {
    const n = await stampChecked();
    if (n) console.log(`🕒 נחתמו ${n} שורות שסומנו כהוזנו`);
  } catch (e) {
    console.error('חותמת זמן:', e.message || e);
  }
}

function startPolling(session) {
  const every = Math.max(20, Number(process.env.POLL_SECONDS || 60)) * 1000;
  console.log(`🔍 סורק את הקבוצה ואת הגיליון כל ${every / 1000} שניות`);
  setInterval(async () => {
    await pollGroup(session).catch((e) => console.error('סריקה:', e.message || e));
    await retryOpen(session).catch((e) => console.error('ניסיון חוזר:', e.message || e));
    await reportOpen(session).catch((e) => console.error('דיווח:', e.message || e));
    pollStamps();
  }, every);
}

function short(m) {
  return String(m || '').split('\n')[0].slice(0, 140);
}

// ── עלייה ───────────────────────────────────────────────────────────
function preflight() {
  const problems = [];
  if (!visionAvailable()) problems.push('חסר GEMINI_API_KEY — בלעדיו אי אפשר לקרוא קבלות.');
  if (!sheetsConfigured()) problems.push('חסרות הגדרות Google Sheets (GOOGLE_SHEET_ID / SERVICE_ACCOUNT_EMAIL / PRIVATE_KEY).');
  if (!GROUP_ID) problems.push('חסר RECEIPTS_GROUP_ID — הבוט יעלה במצב גילוי בלבד ולא יעבד כלום.');
  return problems;
}

async function boot() {
  console.log('⏳ מאתחל את בוט הקבלות...');
  console.log(`   node ${process.version} · AI: ${visionAvailable() ? 'gemini' : 'none'} · אחסון: ${storageMode()} · קישורים: ${servingConfigured() ? "פעיל" : "כבוי"} · PORT=${PORT}`);
  console.log(`   מצב: ${ONLY_FROM_ME ? 'רק תמונות ששלחתי אני' : 'תמונות של כל חבר בקבוצה'}`);

  for (const p of preflight()) console.warn(`⚠️  ${p}`);

  const session = createSession({ groupId: GROUP_ID, onlyFromMe: ONLY_FROM_ME, onReceipt, onText });
  global.__session = session;

  // הסורק מתחיל לרוץ ברגע שהחיבור מוכן
  session.client.on('ready', () => {
    setTimeout(() => pollGroup(session).catch(() => {}), 8000);   // סריקה ראשונה מיד
    loadAwaiting();     // שאלה שנשאלה לפני הפריסה ועוד לא נענתה
    startPolling(session);
  });

  await session.client.initialize().catch((e) => {
    console.error('❌ האתחול נכשל —', e.message || e);
    process.exit(1);
  });
}

// ── שרת קטן: עמוד בריאות + הורדת קבלות ──────────────────────────────
//
//  שתי נקודות בלבד. אין דפדוף בתיקייה, אין רשימת קבצים, ואין שום
//  דרך להגיע לקובץ בלי לדעת את המזהה בן 32 התווים שלו.
// מאיזה מקור מותר לקרוא מאיתנו. ריק = אף אחד (התנהגות ברירת המחדל
// של הדפדפן). מוגדר רק כדי שהכלי שממלא את טופס ההוצאות יוכל למשוך
// את הקבלות — הכיוון הוא מאיתנו אליו, אף פעם לא הפוך.
const ALLOW_ORIGIN = (process.env.ALLOW_ORIGIN || '').trim();

function cors(req, headers = {}) {
  const origin = req.headers.origin;
  if (!ALLOW_ORIGIN || origin !== ALLOW_ORIGIN) return headers;
  return {
    ...headers,
    'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    'Vary': 'Origin',
  };
}

// גוף בקשה כ-JSON, עם תקרה. בלי התקרה שליחה אחת גדולה מספיקה
// כדי למלא את הזיכרון של המכונה הקטנה שעליה זה רץ.
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('הגוף גדול מדי')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('JSON לא תקין')); }
    });
    req.on('error', reject);
  });
}

// מפתח לנקודת הקבלות הממתינות — נגזר מאותו סוד של הקישורים
const PENDING_KEY = process.env.LINK_SECRET
  ? crypto.createHash('sha256').update(`${process.env.LINK_SECRET}:pending`).digest('hex').slice(0, 32)
  : null;


// ── קבלות ששמורות בדרייב ────────────────────────────────────────────
//
//  כשמישהו אחר (למשל עוזר AI) מזין את השורה ושומר את התמונה בדרייב,
//  בעמודת הקבלה יש קישור של דרייב. הסימנייה לא יכולה להוריד אותו
//  ישירות — דרייב לא מאפשר הורדה מתוך דף של אתר אחר. לכן /pending
//  מחליף אותו בכתובת שלנו, /g/<מזהה>, והשרת מוריד את הקובץ מדרייב
//  בעזרת חשבון השירות ומגיש אותו לסימנייה.
//
//  מגישים רק קבצים שיושבים בתיקיית הקבלות (RECEIPTS_DRIVE_FOLDER_ID).
//  בלי ההגבלה, מי שמחזיק במפתח היה יכול למשוך כל קובץ ששותף עם חשבון
//  השירות — כולל התיקיות של העמיתים.
const RECEIPTS_DRIVE_FOLDER = (process.env.RECEIPTS_DRIVE_FOLDER_ID || '').trim();
const DRIVE_MIME = /^(image\/(jpeg|png|webp|heic|heif|gif)|application\/pdf)$/i;

function driveFileId(link) {
  const s = String(link || '');
  if (!/^https:\/\/(drive|docs)\.google\.com\//.test(s)) return null;
  const m = /\/file\/d\/([A-Za-z0-9_-]{10,})/.exec(s) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(s);
  return m ? m[1] : null;
}

function withDriveProxy(rows) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base || !PENDING_KEY) return rows;
  return rows.map((r) => {
    const id = driveFileId(r.url);
    return id ? { ...r, url: `${base}/g/${id}?k=${PENDING_KEY}` } : r;
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    // בלי Allow-Methods/Headers הדפדפן יחסום את ה-POST של /done עוד
    // לפני שהוא נשלח — הבקשה המקדימה תיכשל בשקט
    res.writeHead(204, cors(req, {
      'Access-Control-Max-Age': '86400',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    }));
    res.end();
    return;
  }

  // הקבלות שממתינות להזנה — בשביל הכלי שממלא את הטופס
  //  הסימנייה, כדף להתקנה: גוררים את הכפתור לסרגל המועדפים. העתקה
  //  של קובץ באורך 65 אלף תווים מתוך עורך טקסט היא לא דרך סבירה.
  if (url.pathname === '/bm') {
    if (!PENDING_KEY || url.searchParams.get('k') !== PENDING_KEY) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('אין גישה');
      return;
    }
    let built;
    try {
      //  ?diag=1 מגיש כלי אבחון לרכיב הצרופות במקום את המילוי עצמו
      built = url.searchParams.get('diag')
        ? buildBookmarklet({ api: process.env.PUBLIC_BASE_URL || '', key: PENDING_KEY, source: 'inspect-attach.js', version: 'אבחון' })
        : buildBookmarklet({ api: process.env.PUBLIC_BASE_URL || '', key: PENDING_KEY });
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`בניית הסימנייה נכשלה: ${e.message}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>מילוי טופס הוצאות ${built.version}</title>
<style>
 body{margin:0;background:#F3F5F7;color:#263238;font:16px/1.65 "Segoe UI",Arial,sans-serif;display:grid;place-items:center;min-height:100vh}
 .card{background:#fff;border:1px solid #DAE0E6;border-radius:12px;padding:28px;max-width:560px;margin:20px;display:grid;gap:18px}
 h1{margin:0;font-size:22px}
 .zone{border:2px dashed #DAE0E6;border-radius:10px;padding:22px;text-align:center;display:grid;gap:12px;justify-items:center}
 a.bm{background:#263238;color:#fff;font-weight:700;font-size:17px;padding:11px 24px;border-radius:8px;text-decoration:none;cursor:grab}
 ol{margin:0;padding-inline-start:20px}li{margin:4px 0}
 button{font:inherit;font-weight:600;background:#263238;color:#fff;border:0;border-radius:6px;padding:7px 16px;cursor:pointer}
 .muted{color:#5C6972;font-size:14px}
</style></head><body><div class="card">
<h1>מילוי טופס הוצאות <span class="muted">${built.version}</span></h1>
<div class="zone">
  <b>גרור את הכפתור לסרגל המועדפים</b>
  <a class="bm" id="bm" href="${built.text}" draggable="true">🧾 מילוי הוצאות</a>
  <span class="muted">כבר יש לך סימנייה כזו? גרור את זו למקום ריק ומחק את הישנה.</span>
</div>
<div>
  <b>לא מצליח לגרור?</b>
  <ol>
    <li>לחץ <button id="copy">העתק</button></li>
    <li><code>Ctrl+Shift+O</code> ← קליק ימני על הסימנייה ← עריכה</li>
    <li>בשדה הכתובת: <code>Ctrl+A</code> ואז <code>Ctrl+V</code></li>
  </ol>
</div>
<span class="muted">לחיצה על הכפתור כאן לא תעשה כלום — הוא נועד לרוץ על טופס ההוצאות.</span>
</div>
<script>
document.getElementById('bm').addEventListener('click',function(e){e.preventDefault();alert('גרור אותי לסרגל המועדפים. ללחוץ עליי רק כשטופס ההוצאות פתוח.');});
document.getElementById('copy').addEventListener('click',async function(){
  try{await navigator.clipboard.writeText(document.getElementById('bm').getAttribute('href'));this.textContent='הועתק';}
  catch(err){this.textContent='ההעתקה נחסמה — גרור במקום';}
  setTimeout(()=>{this.textContent='העתק';},2500);
});
</script></body></html>`);
    return;
  }

  if (url.pathname === '/pending') {
    if (!PENDING_KEY || url.searchParams.get('k') !== PENDING_KEY) {
      res.writeHead(403, cors(req, { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    try {
      const rows = withDriveProxy(await pendingRows());
      res.writeHead(200, cors(req, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }));
      res.end(JSON.stringify({ ok: true, count: rows.length, rows }));
    } catch (e) {
      console.error('/pending נכשל:', e.message || e);
      res.writeHead(500, cors(req, { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: short(e.message) }));
    }
    return;
  }

  // סימון ✓ אחרי שהכלי הזין את הקבלה בטופס
  if (url.pathname === '/done') {
    if (!PENDING_KEY || url.searchParams.get('k') !== PENDING_KEY) {
      res.writeHead(403, cors(req, { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, cors(req, { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'method' }));
      return;
    }
    try {
      const body = await readJson(req);
      const items = Array.isArray(body?.rows) ? body.rows.slice(0, 100) : [];
      const { marked, skipped } = await markDone(items);
      if (marked.length) {
        console.log(`✓ סומנו כהוזנו: ${marked.map((m) => m.row).join(', ')}`);
      }
      for (const s of skipped) console.log(`⤫ לא סומנה (שורה ${s.row}): ${s.why}`);
      res.writeHead(200, cors(req, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }));
      res.end(JSON.stringify({ ok: true, marked, skipped }));
    } catch (e) {
      console.error('/done נכשל:', e.message || e);
      res.writeHead(500, cors(req, { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: short(e.message) }));
    }
    return;
  }

  // קבלה מדרייב: /g/<מזהה הקובץ>?k=...
  if (url.pathname.startsWith('/g/')) {
    if (!PENDING_KEY || url.searchParams.get('k') !== PENDING_KEY) {
      res.writeHead(403, cors(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('אין גישה');
      return;
    }
    const id = url.pathname.slice(3);
    if (!/^[A-Za-z0-9_-]{10,}$/.test(id) || !RECEIPTS_DRIVE_FOLDER) {
      res.writeHead(404, cors(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end(RECEIPTS_DRIVE_FOLDER ? 'לא נמצא' : 'תיקיית הקבלות בדרייב לא הוגדרה');
      return;
    }
    try {
      const meta = await fileMeta(id);
      const ok = meta && !meta.trashed
        && (meta.parents || []).includes(RECEIPTS_DRIVE_FOLDER)
        && DRIVE_MIME.test(meta.mimeType || '');
      if (!ok) {
        res.writeHead(404, cors(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
        res.end('לא נמצא');
        return;
      }
      const file = await openFile(id);
      res.writeHead(200, cors(req, {
        'Content-Type': meta.mimeType,
        ...(meta.size ? { 'Content-Length': meta.size } : {}),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.name || id)}`,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      }));
      Readable.fromWeb(file.body).pipe(res);
    } catch (e) {
      console.error('/g נכשל:', e.message || e);
      res.writeHead(502, cors(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('הורדה מדרייב נכשלה');
    }
    return;
  }

  // הורדת קבלה: /r/<מזהה>.jpg
  if (url.pathname.startsWith('/r/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const file = resolveServed(decodeURIComponent(url.pathname.slice(3)));
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('לא נמצא');
      return;
    }
    // filename* מקודד לפי RFC 5987 — בלעדיו שם קובץ בעברית נשבר
    res.writeHead(200, cors(req, {
      'Content-Type': file.mime,
      'Content-Length': file.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    }));
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file.path).pipe(res);
    return;
  }

  // כל השאר — עמוד בריאות, בלי שום מידע רגיש
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    up: Math.round((Date.now() - STARTED_AT) / 1000),
    wa: global.__session?.state || 'starting',
    processed,
    failed,
  }));
}).listen(PORT, () => console.log(`🌐 שרת על פורט ${PORT} (בריאות + הורדת קבלות)`));

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// ── סגירה מסודרת ────────────────────────────────────────────────────
//
//  החיבור לוואטסאפ נשמר בפרופיל של דפדפן. כשהתהליך נהרג באמצע —
//  אתחול של השרת, docker stop — הפרופיל נשאר פתוח למחצה, והשחזור
//  בעלייה הבאה נכשל: הבוט חוזר לבקש QR. זה קרה באתחול של השרת,
//  ואחריו הוא היה מנותק יממה בלי שאיש ידע.
//
//  כאן סוגרים את הדפדפן לפני היציאה, כדי שהפרופיל ייכתב עד הסוף.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (shuttingDown) return;      // דוקר שולח SIGTERM ואז SIGKILL
    shuttingDown = true;
    console.log(`⏹️  ${sig} — סוגר את החיבור לוואטסאפ...`);

    // דוקר ממתין 10 שניות לפני הרג. יוצאים לפני, גם אם הסגירה נתקעה.
    const giveUp = setTimeout(() => {
      console.log('   הסגירה מתארכת — יוצא בכל זאת');
      process.exit(0);
    }, 8000);

    try {
      await global.__session?.client?.destroy();
      console.log('   ✅ נסגר כמו שצריך');
    } catch (e) {
      console.error('   סגירה נכשלה:', e.message || e);
    }
    clearTimeout(giveUp);
    process.exit(0);
  });
}

boot().catch((e) => {
  console.error('❌ עלייה נכשלה:', e);
  process.exit(1);
});

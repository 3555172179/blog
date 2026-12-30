import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { notifyPublished } from './notify.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const PLAN_PATH = join(REPO_ROOT, '.github', 'blog-plan.json');
const CONTENT_DIR = join(REPO_ROOT, 'src', 'content');

const publicConfig = {
  endpoint: 'https://blog-updater-20597.app.workbuddy.host',
  publishableKey: 'wbpk_UEL24iNzMZsCd0hZ3wwCWO_GGOErhr41lic6NordSBQ9Nj7YzgSGroE',
};

const cloud = createWorkBuddyCloud({
  endpoint: publicConfig.endpoint,
  publishableKey: publicConfig.publishableKey,
});

const log = (...args) => console.log('[blog-bot]', ...args);
const fail = (msg) => { console.error('[blog-bot] FATAL:', msg); process.exit(1); };

// ---------- date helpers (Asia/Shanghai) ----------
function todayShanghai() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}
function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

// 一天内有多个窗口触发点，是否发布必须按日期固定；若每次触发都重新掷骰子，
// 前面跳过会被后面的触发翻盘，1 到 2 天的间隔就形同虚设。
function publishOnOneDayGap(today, probability) {
  let h = 2166136261;
  for (const c of today) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 1000) / 1000 < probability;
}

// 触发点本身已落在北京时间 20:00-22:00 窗口内，这里只做很短的随机抖动，
// 不再睡一两个小时。GitHub 经常把 cron 延迟数小时，长睡会撞上 job 超时被取消。
// Asia/Shanghai 固定 UTC+8，无夏令时。
async function waitForRandomPublishTime() {
  if (!process.env.GITHUB_ACTIONS) {
    log('not running in CI, skipping random publish-time wait');
    return true;
  }
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    log('manual trigger, skipping random publish-time wait');
    return true;
  }
  const now = Date.now();
  const sh = new Date(now + 8 * 3600 * 1000); // UTC 对象，其 UTC 字段即北京时间
  const cstHour = sh.getUTCHours();

  // 不在 20:00-22:00 窗口内就立即发布。GitHub 常把 cron 延迟数小时，
  // 若凌晨触发时还去等"今天晚上 20 点"，就会睡十几个小时撞上 job 超时被取消。
  if (cstHour < 20 || cstHour >= 22) {
    log(`scheduler fired at ${cstHour}:xx CST, outside the 20:00-22:00 window; publishing immediately to avoid a missed day`);
    return true;
  }

  const base = Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate(), 12, 0, 0); // 20:00 CST
  const windowEnd = base + 120 * 60 * 1000; // 22:00 CST
  const jitter = Math.floor(Math.random() * 10) * 60 * 1000;
  const target = Math.min(now + jitter, windowEnd - 60 * 1000);
  const waitMs = target - now;
  if (waitMs > 0) {
    const hh = String(new Date(target + 8 * 3600 * 1000).getUTCHours()).padStart(2, '0');
    const mm = String(new Date(target + 8 * 3600 * 1000).getUTCMinutes()).padStart(2, '0');
    log(`waiting ${Math.round(waitMs / 60000)} min until ${hh}:${mm} CST`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return true;
}

// ---------- LLM ----------
async function pickModel(settings) {
  const models = await cloud.llm.models.list();
  const selectable = models.filter((m) => m.disabled !== true).map((m) => m.id);
  if (selectable.includes(settings.model)) return settings.model;
  if (selectable.includes(settings.fallbackModel)) return settings.fallbackModel;
  return selectable[0] ?? fail('No selectable LLM model available');
}

async function chatOnce(model, system, user) {
  let answer = '';
  for await (const chunk of cloud.llm.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    stream: true,
    temperature: 0.8,
  })) {
    if (chunk.choices?.[0]?.delta?.content) answer += chunk.choices[0].delta.content;
  }
  return answer.trim();
}

// 模型偶尔会在 JSON 字符串里写裸换行，或漏转义引号，直接 JSON.parse 就失败。
// 这里用一个最小状态机把字符串内部的裸换行转成 \n，再解析一次。
function repairJsonStrings(src) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of src) {
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') continue;
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('no JSON object found in model output');
  const slice = raw.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    try {
      return JSON.parse(repairJsonStrings(slice));
    } catch {
      throw new Error('model output is not valid JSON even after repair');
    }
  }
}

const STYLE_RULES = `
写作硬约束：
- 第一人称叙述，围绕一件具体的事写，交代真实代价，允许误判。开头形式必须多样：禁止用"某年某月某日几点，我坐在书桌/电脑前"这类时间加地点的固定句式开场；可从一句对话、一个物件、一处异常、一个决定或一个具体问题切入。不同文章不得复用同一套开头，正文也不要写精确到年月日和钟点的开场时间。
  First-person narration around one concrete incident with a real cost. Vary the opening: never use a fixed "time + I sat at my desk" pattern. Open with dialogue, an object, an anomaly, a decision, or a question. Do not reuse the same opening across posts, and do not open with an exact date and clock time.
- 作者背景事实只作校验尺度，不是必须写进文章的素材。不要为了"体现真实"而在开头或正文堆砌"我在淄博/骑摩托/几公里/几分钟"这类自我介绍式的事实标签，读者不关心，会显得生硬。只有当文章主题确实需要举例、且事实能自然融入叙事时才可用，且全文最多点到一次。
  Author background facts are a consistency check, NOT material you must display. Do NOT stuff self-intro labels like "I live in Zibo / ride a motorcycle / X km / Y minutes" into the opening or body just to prove authenticity; that reads stiff. Use a fact only when the topic genuinely needs an example and it fits the narrative naturally, at most once in the whole post.
- 若文中确实提到通勤距离或时间，必须与真实量级一致：单程约 2 公里多，一天两个来回约 10 公里，一个月约 200 公里出头，单程实际十来分钟。不得写成"一周两百公里""单程半小时"这类对不上的数。
  If commute distance or time is genuinely mentioned, keep it consistent with the real scale: about 2 km each way, roughly 10 km a day, just over 200 km a month, ten to twelve minutes door to door. Never write things like 200 km in a week or a 30 minute one way commute.
- 禁止列要点清单，禁止"首先/其次/最后"式结构，禁止"综上所述"式总结升华。
- 标题含搜索词（问题现象 + 方法/结论），不要文学化短句。
- description 是搜索结果第二行，要带关键词。
- 篇幅 600 至 900 字。
- 正文小标题一律用两个井号开头（## ），绝对不要出现只有一个井号的行。
- 不写具体公司名、客户名、品牌名、产品名或内部业务数字；举例只到经营范围为止。
- 像人说话，不要 AI 腔：不用"在当今时代""随着...的发展""值得注意的是""不仅...更是..."这类句式。
`;

const zhSystem = `你是外贸从业者的个人博客作者，站点定位：外贸、建站运营、英文学习、生活分析。${STYLE_RULES}
输出要求：只输出一个 JSON 对象（可以包在 \`\`\`json 代码块里），字段：
- "slug": 英文 URL slug，3 至 6 个小写英文单词、连字符连接、含文章关键词，例如 "english-learning-plateau-b1-b2"。必须是纯小写字母数字和连字符。
- "title": 中文标题（如需冒号用全角冒号"："，不要半角冒号加空格）
- "description": 中文描述（用半角双引号包裹的内容里不能再出现未转义双引号）
- "body": 中文正文（markdown，可用 ## 小标题，但不要一级标题，不要以标题开头）
JSON 字符串内的换行写成 \\n，保证 JSON 合法可解析。`;

const enSystem = `You are the English-language author of a foreign-trade practitioner's personal blog covering international trade, website building and operations, English learning, and life analysis.${STYLE_RULES}
Use American spelling. Write number ranges like "7 to 10". Never use em dashes or en dashes anywhere.
Output requirements: output ONLY one JSON object (may be wrapped in a \`\`\`json code block) with fields:
- "title": the English title (avoid colons followed by spaces; use a colon without space if needed, or restructure)
- "description": the English meta description (no unescaped double quotes inside)
- "body": the English article body (markdown, ## subheadings allowed; never start any line with a single # heading, and never start the body with the title)
Write newlines inside JSON strings as \\n so the JSON is valid and parseable.`;

function validateArticle(a, { lang, category, pubDate }) {
  const errs = [];
  const title = (a.title ?? '').trim();
  const desc = (a.description ?? '').trim();
  const body = (a.body ?? '').trim();
  if (!title || title.length < 8) errs.push('title missing or too short');
  if (!desc || desc.length < 15) errs.push('description missing or too short');
  if (body.length < (lang === 'zh' ? 550 : 2200)) errs.push(`body too short (${body.length})`);
  if (lang === 'en' && /[—–]/.test(title + desc + body)) errs.push('em/en dash found in English text');
  // h1 = line starting with "# " (not "## ")
  if (/^# /m.test(body)) errs.push('h1 heading found in body');
  if (lang === 'zh' && !/^[a-z0-9]+(-[a-z0-9]+){2,5}$/.test((a.slug ?? '').trim())) {
    errs.push('invalid slug: must be 3-6 lowercase english words joined by hyphens');
  }
  return { errs, title, desc, body, slug: (a.slug ?? '').trim() };
}

function buildFrontmatter({ title, description, pubDate, category, lang }) {
  const quotedTitle = lang === 'zh' ? title : `"${title.replace(/"/g, '\\"')}"`;
  const quotedDesc = `"${description.replace(/"/g, '\\"')}"`;
  return `---
title: ${quotedTitle}
description: ${quotedDesc}
pubDate: ${pubDate}
updatedDate:
tags: [${lang === 'zh' ? '外贸手记' : 'foreign-trade-notes'}]
category: ${category}
draft: false
---`;
}

function uniqueSlug(slug, lang) {
  let s = (slug ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!s || s.length < 5) s = 'blog-post';
  let candidate = s;
  let i = 2;
  while (existsSync(join(CONTENT_DIR, lang, 'blog', `${candidate}.md`))) {
    candidate = `${s}-${i}`;
    i += 1;
  }
  return candidate;
}

async function generateArticle(model, settings, { topic, category, pubDate, lang, slug }) {
  const JSON_HINT = lang === 'zh'
    ? '\n另外：上次输出不是合法 JSON（常见原因是字符串里有未转义的换行或引号）。这次务必只输出一个合法 JSON 对象，所有换行写成 \\n，字段值内部的引号要转义。'
    : '\nAlso: the previous output was not valid JSON (usually unescaped newlines or quotes inside strings). This time output exactly one valid JSON object, write newlines as \\n, and escape any quotes inside values.';

  const attempt = async (modelName, extraError) => {
    const hint = (extraError ? `\n注意，上次输出有以下问题，必须修正：${extraError}` : '') + JSON_HINT;
    if (lang === 'zh') {
      const user = `选题：${topic}\n板块（category 字段值）：${category}\n发布日期：${pubDate}\n请按系统规则写这篇中文文章。${hint}`;
      const raw = await chatOnce(modelName, zhSystem, user);
      const parsed = extractJson(raw);
      const check = validateArticle(parsed, { lang, category, pubDate });
      if (check.errs.length) throw new Error(check.errs.join('; '));
      return check;
    }
    const user = `Topic (as previously decided for the Chinese version): ${topic}\nCategory (frontmatter category value): ${category}\nPublish date: ${pubDate}\nUse this exact URL slug (do not change it, the Chinese version already uses it): ${slug}\nWrite the English article as its own piece, not a word-for-word translation of a Chinese draft. ${hint}`;
    const raw = await chatOnce(modelName, enSystem, user);
    const parsed = extractJson(raw);
    const check = validateArticle(parsed, { lang, category, pubDate });
    if (check.errs.length) throw new Error(check.errs.join('; '));
    return check;
  };

  const models = [model, ...(settings.fallbackModel && settings.fallbackModel !== model ? [settings.fallbackModel] : [])]
    .filter(Boolean);

  let lastErr;
  for (const m of models) {
    for (let i = 0; i < 2; i += 1) {
      try {
        return await attempt(m, i === 0 ? '' : lastErr?.message);
      } catch (e) {
        // 限流是账号级问题，重试和换模型都无意义，直接抛出交给 main 优雅退出。
        if (e.status === 429 || e.error?.code === 'quota_rate_limited') throw e;
        lastErr = e;
        log(`${lang} attempt ${i + 1} with ${m} failed: ${e.message}`);
      }
    }
    if (models.indexOf(m) < models.length - 1) log(`${lang} switching to fallback model`);
  }
  throw lastErr;
}

// ---------- main ----------
async function main() {
  const plan = JSON.parse(readFileSync(PLAN_PATH, 'utf8'));
  const settings = plan.settings;
  const today = todayShanghai();
  const force = process.env.FORCE_PUBLISH === '1';
  log('today =', today, 'lastPublishDate =', plan.lastPublishDate, 'force =', force);

  const gap = daysBetween(plan.lastPublishDate, today);
  if (!force) {
    if (gap <= 0) { log('Already published today or date not advanced; skipping.'); return; }
    if (gap === 1 && !publishOnOneDayGap(today, settings.singleGapPublishProbability ?? 0.5)) {
      log('Deterministic skip on 1-day gap; no publish today.');
      return;
    }
  }

  const pending = plan.topics.filter((t) => t.status === 'pending');
  if (pending.length === 0) fail('No pending topics left; refill the plan.');

  // Category balance: any category idle more than N days jumps the queue.
  let target = pending[0];
  for (const [category, lastDate] of Object.entries(plan.lastPublishedByCategory)) {
    const idleDays = lastDate ? daysBetween(lastDate, today) : Infinity;
    if (idleDays > (settings.maxCategoryIdleDays ?? 7)) {
      const rescue = pending.find((t) => t.category === category);
      if (rescue) { target = rescue; log(`Category ${category} idle ${idleDays} days; jumping queue.`); }
      break;
    }
  }
  log('target topic:', target.id, target.category, target.topic);

  // 决定要发之后，再等到北京时间 20:00 到 22:00 之间的随机时刻
  if (!(await waitForRandomPublishTime())) return;

  const model = await pickModel(settings);
  log('using model:', model);

  const zh = await generateArticle(model, settings, { topic: target.topic, category: target.category, pubDate: today, lang: 'zh' });
  const finalSlug = uniqueSlug(zh.slugInput ?? zh.slug ?? '', 'zh');
  log('slug:', finalSlug, '| zh title:', zh.title);

  const en = await generateArticle(model, settings, { topic: target.topic, category: target.category, pubDate: today, lang: 'en', slug: finalSlug });

  const zhPath = join(CONTENT_DIR, 'zh', 'blog', `${finalSlug}.md`);
  const enPath = join(CONTENT_DIR, 'en', 'blog', `${finalSlug}.md`);
  writeFileSync(zhPath, `${buildFrontmatter({ title: zh.title, description: zh.desc, pubDate: today, category: target.category, lang: 'zh' })}\n\n${zh.body}\n`, 'utf8');
  writeFileSync(enPath, `${buildFrontmatter({ title: en.title, description: en.desc, pubDate: today, category: target.category, lang: 'en' })}\n\n${en.body}\n`, 'utf8');

  // Update plan
  target.status = 'published';
  target.publishedDate = today;
  target.slug = finalSlug;
  plan.lastPublishDate = today;
  plan.lastPublishedByCategory[target.category] = today;
  writeFileSync(PLAN_PATH, JSON.stringify(plan, null, 2) + '\n', 'utf8');

  // Commit & push
  execSync('git add -- "' + zhPath + '" "' + enPath + '" "' + PLAN_PATH + '"', { cwd: REPO_ROOT, stdio: 'inherit' });
  const staged = execSync('git diff --cached --name-only', { cwd: REPO_ROOT, encoding: 'utf8' }).trim().split('\n');
  log('staged files:', staged.join(', '));
  if (staged.length !== 3) fail(`Expected exactly 3 staged files, got ${staged.length}`);
  execSync(`git commit -m "Add bilingual post: ${finalSlug}"`, { cwd: REPO_ROOT, stdio: 'inherit' });

  const token = process.env.GITHUB_TOKEN;
  if (token) {
    execSync(`git push https://x-access-token:${token}@github.com/3555172179/blog.git main`, { cwd: REPO_ROOT, stdio: 'inherit' });
  } else {
    execSync('git push origin main', { cwd: REPO_ROOT, stdio: 'inherit' });
  }
  log('PUSHED. Published', finalSlug, `(${target.category}) on ${today}`);

  // WeChat notification is best-effort and never fails the publish.
  await notifyPublished({
    zhTitle: zh.title,
    enTitle: en.title,
    slug: finalSlug,
    category: target.category,
    date: today,
  });
}

main().catch((e) => {
  if (e?.status === 429 || e?.error?.code === 'quota_rate_limited') {
    log('quota rate limited; skipping this run cleanly. No files were changed.');
    process.exit(0);
  }
  fail(e?.error?.code ? `${e.error.code}: ${e.message}` : (e.stack ?? e.message));
});

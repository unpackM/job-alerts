import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const dataDir = path.join(rootDir, "data");
const dbPath = path.join(dataDir, "jobs-db.json");
const envPath = path.join(rootDir, ".env");
const execFileAsync = promisify(execFile);

// A UA that self-identifies as a bot, with no Accept-Language/browser headers, is
// exactly what WAFs (Coupang/Catch/Wanted/Remember all run one) key off to 403 us.
// Declared up here (not next to fetchText) because runOnce() is invoked from the
// top-level do-while below before the engine would otherwise reach this line.
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const CURL_BIN = process.platform === "win32" ? "curl.exe" : "curl";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const telegramTest = args.has("--telegram-test");
const loop = args.has("--loop");
const collectOnly = args.has("--collect-only");
const listAll = args.has("--list-all");
const largeSummary = args.has("--large-summary");
const summaryYesterday = args.has("--summary-yesterday");
const summaryToday = args.has("--summary-today");
const summaryMode = summaryYesterday || summaryToday;
const checkSources = process.argv.find((arg) => arg.startsWith("--check-sources="))?.split("=").slice(1).join("=") || "";

await loadEnv();

const minScore = Number(process.env.JOB_ALERTS_MIN_SCORE || 60);
const dailySummaryScore = Number(process.env.JOB_ALERTS_DAILY_SUMMARY_SCORE || 50);
const largeSummaryScore = Number(process.env.JOB_ALERTS_LARGE_SUMMARY_SCORE || 70);

const JOB_PATTERN = new RegExp([
  "\\ucc44\\uc6a9",
  "\\ubaa8\\uc9d1",
  "\\uacbd\\ub825",
  "Experienced",
  "Career",
  "Business",
  "Manager",
  "PM",
  "\\uc804\\ub7b5",
  "\\uae30\\ud68d",
  "\\uc81c\\ud734",
  "\\ud30c\\ud2b8\\ub108",
  "Growth",
  "\\uba64\\ubc84\\uc2ed",
  "\\uad6c\\ub3c5",
  "B2C",
  "Subscription",
  "\\ud648\\ud398\\uc774\\uc9c0",
  "\\uc0ac\\uc5c5\\uc6b4\\uc601"
].join("|"), "i");

if (telegramTest) {
  await sendTelegram("job-alerts Telegram 연결 테스트입니다.");
  console.log("Telegram test message sent.");
  process.exitCode = 0;
}

if (!telegramTest) {
do {
  await runOnce({ collectOnly, listAll, largeSummary, summaryYesterday, summaryToday, summaryMode });
  if (!loop) break;
  const base = Number(process.env.JOB_ALERTS_INTERVAL_SECONDS || 10800);
  const jitter = Math.floor(Math.random() * Number(process.env.JOB_ALERTS_JITTER_SECONDS || 600));
  await sleep((base + jitter) * 1000);
} while (true);
}

async function runOnce(options = {}) {
  const targets = await readJson(path.join(rootDir, "config", "targets.json"));
  const keywords = await readJson(path.join(rootDir, "config", "keywords.json"));
  const db = await readDb();

  const runStartedAt = new Date().toISOString();
  const detectedJobs = [];
  const errors = [];
  const sourceChecks = [];
  const requestDelayMs = Number(process.env.JOB_ALERTS_REQUEST_DELAY_MS || 900);
  const sameHostDelayMs = Number(process.env.JOB_ALERTS_SAME_HOST_DELAY_MS || 8000);
  const lastRequestAtByHost = new Map();

  for (const [index, target] of targets.entries()) {
    if (checkSources && !`${target.source || target.company} ${target.company}`.toLowerCase().includes(checkSources.toLowerCase())) continue;
    // A flat inter-request delay was enough for ~6 same-domain hits, but adding
    // 2 more Saramin targets (8 total) got every single one timed out — Saramin's
    // WAF reads "same host, back-to-back" as a scrape burst regardless of gap
    // size, so repeat hits to one host need a much longer minimum spacing than
    // hits spread across different hosts.
    let host;
    try {
      host = new URL(target.url).hostname;
    } catch {
      host = target.url;
    }

    if (index > 0) {
      const lastAt = lastRequestAtByHost.get(host);
      const now = Date.now();
      if (lastAt !== undefined && now - lastAt < sameHostDelayMs) {
        await sleep(sameHostDelayMs - (now - lastAt) + Math.floor(Math.random() * 500));
      } else {
        await sleep(requestDelayMs + Math.floor(Math.random() * 400));
      }
    }
    lastRequestAtByHost.set(host, Date.now());

    try {
      const html = await fetchText(target.url);
      const candidates = extractJobCandidates(html, target);
      if (checkSources) {
        sourceChecks.push({
          target: target.company,
          candidates: candidates.length,
          qualified: candidates.filter((candidate) => scoreJob(candidate, keywords).score >= dailySummaryScore).length,
          examples: candidates.slice(0, 3).map(({ company, title, url }) => ({ company, title, url }))
        });
      }
      for (const candidate of candidates) {
        const job = scoreJob(candidate, keywords);
        if (job.score >= dailySummaryScore) {
          detectedJobs.push(job);
        }
      }
    } catch (error) {
      errors.push({
        company: target.company,
        url: target.url,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (checkSources) {
    console.log(JSON.stringify({ filter: checkSources, targets: sourceChecks.length + errors.length, sources: sourceChecks, errors }, null, 2));
    return;
  }

  const newJobs = [];
  const priorCatchJobs = new Map();
  for (const prior of Object.values(db.jobs)) {
    if (!/^Catch(?:\b|\s*-)/i.test(prior.source || "")) continue;
    const key = `${normalizeWhitespace(prior.company).toLowerCase()}|${normalizeWhitespace(prior.title).toLowerCase()}`;
    const existing = priorCatchJobs.get(key);
    if (!existing || (prior.notifiedAt && !existing.notifiedAt)) priorCatchJobs.set(key, prior);
  }
  for (const job of dedupeJobs(detectedJobs)) {
    if (!db.jobs[job.id]) {
      const prior = job.source === "Catch"
        ? priorCatchJobs.get(`${normalizeWhitespace(job.company).toLowerCase()}|${normalizeWhitespace(job.title).toLowerCase()}`)
        : null;
      db.jobs[job.id] = {
        ...job,
        status: prior?.status || "new",
        firstDetectedAt: prior?.firstDetectedAt || runStartedAt,
        lastSeenAt: runStartedAt,
        notifiedAt: prior?.notifiedAt || null
      };
      if (!prior) newJobs.push(db.jobs[job.id]);
    } else {
      db.jobs[job.id].company = job.company;
      db.jobs[job.id].title = job.title;
      db.jobs[job.id].url = job.url;
      db.jobs[job.id].source = job.source;
      db.jobs[job.id].lastSeenAt = runStartedAt;
      db.jobs[job.id].score = job.score;
      db.jobs[job.id].matchedKeywords = job.matchedKeywords;
      db.jobs[job.id].snippet = job.snippet;
    }
  }

  if (options.listAll) {
    const listJobs = await refineWithLLM(
      detectedJobs.filter((job) => job.score >= minScore).sort((a, b) => b.score - a.score)
    ).then((jobs) => jobs.filter((job) => job.llmRelevant !== false));
    const messages = formatListMessages(listJobs, errors);
    if (dryRun) {
      console.log(messages.join("\n\n---\n\n"));
    } else if (!hasTelegramConfig()) {
      console.log(messages.join("\n\n---\n\n"));
      console.log("Telegram/GitHub relay config is missing.");
    } else {
      for (const message of messages) {
        await sendTelegram(message);
        await sleep(1000);
      }
    }
  }

  if (options.largeSummary) {
    const largeJobs = dedupeJobs(detectedJobs)
      .filter((job) => isLargeCompanyJob(job))
      .filter((job) => !isRecruitingAgencyNoise(job))
      .filter((job) => hasLargeSummaryRoleFit(job))
      .filter((job) => job.score >= largeSummaryScore)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return String(a.company).localeCompare(String(b.company), "ko-KR");
      });
    const refinedLargeJobs = await refineWithLLM(largeJobs);
    const messages = formatLargeSummaryMessages(
      refinedLargeJobs.filter((job) => job.llmRelevant !== false),
      errors,
      detectedJobs.length
    );
    if (dryRun) {
      console.log(messages.join("\n\n---\n\n"));
    } else if (!hasTelegramConfig()) {
      console.log(messages.join("\n\n---\n\n"));
      console.log("Telegram/GitHub relay config is missing.");
    } else {
      for (const message of messages) {
        await sendTelegram(message);
        await sleep(1000);
      }
    }
  }

  const alertCandidates = options.collectOnly || options.summaryMode || options.listAll || options.largeSummary ? [] : Object.values(db.jobs)
    .filter((job) => job.lastSeenAt === runStartedAt && !job.notifiedAt && job.status !== "llm-rejected")
    .filter((job) => job.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
  const refinedCandidates = await refineWithLLM(alertCandidates);
  const alertJobs = refinedCandidates.filter((job) => job.llmRelevant !== false);

  // Judged-and-rejected postings stay live on the source site, so without this
  // they'd be re-sent to the LLM (and cost a token) on every future run forever.
  for (const job of refinedCandidates) {
    if (job.llmRelevant === false) {
      db.jobs[job.id].status = "llm-rejected";
      db.jobs[job.id].llmReason = job.llmReason || null;
    }
  }

  if (alertJobs.length > 0) {
    const message = formatTelegramMessage(alertJobs, errors);
    if (dryRun) {
      console.log(message);
    } else if (!hasTelegramConfig()) {
      console.log(message);
      console.log("Telegram/GitHub relay config is missing. Set TELEGRAM_* or TELEGRAM_VIA_GITHUB=1 with GH_TOKEN.");
    } else {
      await sendTelegram(message);
      for (const job of alertJobs) {
        db.jobs[job.id].status = "notified";
        db.jobs[job.id].notifiedAt = new Date().toISOString();
      }
    }
  }

  let summarySent = false;
  let summaryJobs = [];
  if (options.summaryMode) {
    const period = getKstPeriod(options.summaryYesterday ? -1 : 0);
    const summaryKey = `${options.summaryYesterday ? "yesterday" : "today"}:${period.label}`;
    db.summaryNotifications ||= {};
    summaryJobs = Object.values(db.jobs)
      .filter((job) => job.firstDetectedAt)
      .filter((job) => new Date(job.firstDetectedAt) >= period.startUtc && new Date(job.firstDetectedAt) < period.endUtc)
      .filter((job) => job.score >= dailySummaryScore)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return String(a.firstDetectedAt).localeCompare(String(b.firstDetectedAt));
      });

    if (db.summaryNotifications[summaryKey] && !dryRun) {
      console.log(`Summary already sent for ${summaryKey}.`);
    } else {
      const messages = formatSummaryMessages({
        jobs: summaryJobs,
        errors,
        period,
        kind: options.summaryYesterday ? "yesterday" : "today",
        detected: detectedJobs.length,
        newJobs: newJobs.length
      });
      if (dryRun) {
        console.log(messages.join("\n\n---\n\n"));
      } else if (!hasTelegramConfig()) {
        console.log(messages.join("\n\n---\n\n"));
        console.log("Telegram/GitHub relay config is missing. Set TELEGRAM_* or TELEGRAM_VIA_GITHUB=1 with GH_TOKEN.");
      } else {
        for (const message of messages) {
          await sendTelegram(message);
          await sleep(1000);
        }
        db.summaryNotifications[summaryKey] = {
          sentAt: new Date().toISOString(),
          jobs: summaryJobs.length,
          detected: detectedJobs.length,
          newJobs: newJobs.length
        };
        summarySent = true;
      }
    }
  }

  const mode = options.summaryYesterday ? "summary-yesterday"
    : options.summaryToday ? "summary-today"
    : options.collectOnly ? "collect-only"
    : options.listAll ? "list-all"
    : options.largeSummary ? "large-summary"
    : "immediate-alert";

  db.runs.unshift({
    startedAt: runStartedAt,
    targets: targets.length,
    detected: detectedJobs.length,
    newJobs: newJobs.length,
    alerted: alertJobs.length,
    mode,
    summaryJobs: summaryJobs.length,
    summarySent,
    errors
  });
  db.runs = db.runs.slice(0, 100);

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(dbPath, `${JSON.stringify(db, null, 2)}\n`, "utf8");

  console.log(JSON.stringify({
    startedAt: runStartedAt,
    targets: targets.length,
    detected: detectedJobs.length,
    newJobs: newJobs.length,
    alerted: alertJobs.length,
    mode,
    summaryJobs: summaryJobs.length,
    summarySent,
    errors: errors.length,
    errorDetail: errors,
    dbPath
  }, null, 2));
}

async function loadEnv() {
  try {
    const text = await fs.readFile(envPath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env is optional for dry runs.
  }
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function readDb() {
  try {
    return JSON.parse(await fs.readFile(dbPath, "utf8"));
  } catch {
    return { jobs: {}, runs: [] };
  }
}

async function fetchText(url) {
  try {
    const response = await fetch(url, {
      headers: {
        "user-agent": BROWSER_USER_AGENT,
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
      },
      redirect: "follow"
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.text();
  } catch (fetchError) {
    try {
      const curlArgs = [
        "-L",
        "--silent",
        "--show-error",
        "--max-time",
        "20",
        "-A",
        BROWSER_USER_AGENT,
        "-H",
        "Accept-Language: ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
      ];
      if (process.platform === "win32") curlArgs.push("--ssl-no-revoke");
      curlArgs.push(url);
      const { stdout } = await execFileAsync(CURL_BIN, curlArgs, {
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true
      });
      if (!stdout || stdout.length < 100) {
        throw new Error("empty curl response");
      }
      return stdout;
    } catch (curlError) {
      const fetchMessage = fetchError instanceof Error ? fetchError.message : String(fetchError);
      const curlMessage = curlError instanceof Error ? curlError.message : String(curlError);
      throw new Error(`fetch failed: ${fetchMessage}; curl failed: ${curlMessage}`);
    }
  }
}

function extractJobCandidates(html, target) {
  const isAggregator = isAggregatorSource(target.source || target.company);
  const embedded = extractEmbeddedJobCandidates(html, target);

  // For aggregator sites, try structured HTML parsing first
  if (isAggregator) {
    const structured = extractStructuredCards(html, target);
    if (structured.length > 0) return dedupeCandidates([...structured, ...embedded]);
    if (/catch/i.test(target.source || target.company || "")) return embedded;
  }

  const cleanText = htmlToText(html);
  const allLines = cleanText
    .split(/\n+/)
    .map((line) => normalizeWhitespace(line))
    .filter((line) => line.length >= 2 && line.length <= 220);

  const textCandidates = allLines
    .map((line, idx) => {
      if (line.length < 8) return null;
      if (!JOB_PATTERN.test(line)) return null;
      if (isNoiseLine(line)) return null;

      const title = guessTitle(line);
      const company = isAggregator
        ? findCompanyInContext(allLines, idx)
        : inferCompanyName(title, target);
      if (!company) return null;

      return {
        company,
        source: target.source || target.company,
        url: target.url,
        title,
        snippet: line,
        targetTags: target.tags || [],
        targetTier: target.tier || 3,
        targetFixedCompany: Boolean(target.fixedCompany)
      };
    })
    .filter(Boolean)
    .slice(0, 80);

  return dedupeCandidates([...embedded, ...textCandidates]).slice(0, 120);
}

function extractStructuredCards(html, target) {
  const source = target.source || target.company || "";
  let pairs = [];

  if (/saramin/i.test(source)) {
    pairs = parseSaraminCards(html);
  } else if (/catch/i.test(source)) {
    pairs = parseCatchCards(html);
  } else if (/wanted/i.test(source)) {
    pairs = parseWantedCards(html);
  } else if (/remember/i.test(source)) {
    pairs = parseRememberCards(html);
  }

  return pairs
    .filter((p) => p.company && p.title && p.title.length >= 5)
    .filter((p) => !isGenericCompanyLabel(p.company))
    .filter((p) => !isNoiseLine(p.title))
    .filter((p) => !/catch/i.test(source) || isPortfolioCatchPosting(p))
    .filter((p) => !target.companyPattern || new RegExp(target.companyPattern, "i").test(p.company))
    .map((p) => ({
      company: p.company,
      source: target.source || target.company,
      url: p.url || target.url,
      title: guessTitle(p.title),
      snippet: p.snippet || p.title,
      targetTags: target.tags || [],
      targetTier: target.tier || 3,
      targetCompanyVerified: Boolean(target.companyPattern)
    }));
}

function isPortfolioCatchPosting(posting) {
  const title = String(posting.title || "");
  if (/인턴|계약직|파견직/i.test(title)) return false;
  if (/신입/i.test(title) && !/경력|시니어|Senior/i.test(title)) return false;
  if (/보안엔지니어|소프트웨어 엔지니어|Software Engineer|Developer|Product Designer|UI\/UX 디자이너/i.test(title)) return false;
  return /사업\s*기획|상품\s*기획|서비스\s*(?:기획|운영)|플랫폼\s*기획|경영\s*기획|전략\s*기획|사업\s*개발|사업\s*전략|사업\s*(?:운영|담당)|서비스\s*사업|홈페이지\s*(?:운영|기획)|웹사이트\s*(?:운영|기획)|사이트\s*운영|웹\s*서비스\s*운영|(?:B2C|D2C).{0,20}(?:사업|서비스|기획|운영|플랫폼)|제휴|파트너|멤버십|구독|정기결제|그로스|CRM|리텐션|고객경험|라이프사이클|마케팅|캠페인|프로모션|콘텐츠\s*기획|Growth|Subscription|Business Planning|Business Strategy|Business Development|Business Operations|Product Manager|\bPM\b|\bPO\b/i.test(title);
}

function extractEmbeddedJobCandidates(html, target) {
  const candidates = [];
  const scripts = [
    ...html.matchAll(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi),
    ...html.matchAll(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/gi)
  ].map((m) => m[1]);

  for (const m of html.matchAll(/self\.__next_f\.push\(\s*(\[[\s\S]*?\])\s*\)/g)) {
    scripts.push(m[1]);
  }

  for (const raw of scripts) {
    const text = decodeHtml(raw).trim();
    if (!text || text.length < 20) continue;
    try {
      const data = JSON.parse(text);
      for (const posting of findJobPostings(data)) {
        const title = guessTitle(String(posting.title || "").trim());
        if (!title || title.length < 5 || isNoiseLine(title) || !JOB_PATTERN.test(title)) continue;
        const company = posting.company && !isGenericCompanyLabel(posting.company)
          ? posting.company
          : inferCompanyName(title, target);
        if (!company) continue;
        candidates.push({
          company,
          source: target.source || target.company,
          url: target.url,
          title,
          snippet: title,
          targetTags: target.tags || [],
          targetTier: target.tier || 3,
          targetFixedCompany: Boolean(target.fixedCompany)
        });
      }
    } catch {
      // Non-JSON scripts are ignored.
    }
  }

  return dedupeCandidates(candidates);
}

function extractClassText(html, className) {
  // Saramin wraps titles in an <a> whose tracking href alone can run 300-500+ chars
  // before the visible text, so this needs real headroom or the lazy match never
  // reaches a qualifying closing tag and silently returns "".
  const re = new RegExp(`class="[^"]*${className}[^"]*"[^>]*>([\\s\\S]{0,1000}?)(?=<\\/(?:strong|h[1-6]|a|span|div|p)>)`, "i");
  const m = html.match(re);
  if (!m) return "";
  return htmlToText(m[1]).replace(/\s+/g, " ").trim().slice(0, 60);
}

function parseSaraminCards(html) {
  const cards = [];
  // Each job item in Saramin is wrapped in item_recruit. Real blocks run ~5,500-6,000
  // chars (badges/scrap/apply buttons/category tags before the company block), so a
  // 3000 cap made every block match fail and silently fall through to a much worse
  // generic-text heuristic that couldn't reliably find the company name.
  const itemRe = /class="[^"]*item_recruit[^"]*"([\s\S]{0,9000}?)(?=class="[^"]*item_recruit|<\/ul>|<\/section>)/g;
  for (const m of html.matchAll(itemRe)) {
    const block = m[1];
    const company = extractClassText(block, "corp_name");
    const title = extractClassText(block, "job_tit");
    if (company && title) cards.push({ company, title });
  }
  if (cards.length === 0) {
    // Fallback: corp_name then job_tit in order
    const re = /class="corp_name"[^>]*>[\s\S]{0,200}?<a[^>]*>([\s\S]{0,60}?)<\/a>[\s\S]{0,1000}?class="job_tit"[^>]*>[\s\S]{0,200}?<a[^>]*>([\s\S]{0,200}?)<\/a>/g;
    for (const m of html.matchAll(re)) {
      const company = htmlToText(m[1]).replace(/\s+/g, " ").trim();
      const title = htmlToText(m[2]).replace(/\s+/g, " ").trim();
      if (company && title) cards.push({ company, title });
    }
  }
  return cards;
}

function parseCatchCards(html) {
  const cards = [];
  const re = /<a\b([^>]*href="[^"]*\/NCS\/RecruitInfoDetails\/[^" ]+"[^>]*)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(re)) {
    const href = m[1].match(/href="([^"]+)"/i)?.[1];
    const company = htmlToText(m[2].match(/class="[^"]*\bt1\b[^\"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const title = htmlToText(m[2].match(/class="[^"]*\bname\b[^\"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const category = htmlToText(m[2].match(/class="[^"]*\bt3_1\b[^\"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    if (company && title && href) cards.push({ company, title, snippet: `${title} ${category}`.trim(), url: new URL(decodeHtml(href), "https://www.catch.co.kr").href });
  }
  return cards;
}

function parseWantedCards(html) {
  const cards = [];
  // Wanted SSR: look for JSON data in script tags
  const jsonRe = /<script[^>]*>([\s\S]{0,50000}?)<\/script>/g;
  for (const m of html.matchAll(jsonRe)) {
    const text = m[1];
    if (!text.includes('"company"') && !text.includes('"position"')) continue;
    try {
      const jobMatches = text.matchAll(/"company"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"[^}]*\}[\s\S]{0,500}?"title"\s*:\s*"([^"]+)"/g);
      for (const jm of jobMatches) {
        cards.push({ company: jm[1], title: jm[2] });
      }
    } catch {}
  }
  // HTML fallback for Wanted
  if (cards.length === 0) {
    const re = /class="[^"]*(?:company[-_]?name)[^"]*"[^>]*>([\s\S]{0,200}?)<\/[\s\S]{0,20}>[\s\S]{0,500}?class="[^"]*(?:job[-_]?title|position)[^"]*"[^>]*>([\s\S]{0,200}?)<\//gi;
    for (const m of html.matchAll(re)) {
      const company = htmlToText(m[1]).replace(/\s+/g, " ").trim();
      const title = htmlToText(m[2]).replace(/\s+/g, " ").trim();
      if (company && title) cards.push({ company, title });
    }
  }
  return cards;
}

function parseRememberCards(html) {
  const cards = [];
  // Remember SSR: look for JSON-LD or embedded data
  const jsonRe = /<script[^>]*type="application\/json"[^>]*>([\s\S]{0,100000}?)<\/script>/g;
  for (const m of html.matchAll(jsonRe)) {
    try {
      const data = JSON.parse(m[1]);
      const postings = findJobPostings(data);
      for (const p of postings) {
        if (p.company && p.title) cards.push(p);
      }
    } catch {}
  }
  // HTML fallback
  if (cards.length === 0) {
    const re = /class="[^"]*(?:company[-_]?name|corp)[^"]*"[^>]*>([\s\S]{0,200}?)<\/[\s\S]{0,20}>[\s\S]{0,800}?class="[^"]*(?:job[-_]?title|position[-_]?title)[^"]*"[^>]*>([\s\S]{0,200}?)<\//gi;
    for (const m of html.matchAll(re)) {
      const company = htmlToText(m[1]).replace(/\s+/g, " ").trim();
      const title = htmlToText(m[2]).replace(/\s+/g, " ").trim();
      if (company && title) cards.push({ company, title });
    }
  }
  return cards;
}

function findJobPostings(obj, depth = 0) {
  if (depth > 6 || !obj || typeof obj !== "object") return [];
  const results = [];
  if (obj.company && obj.title && typeof obj.company === "string" && typeof obj.title === "string") {
    results.push({ company: obj.company, title: obj.title });
  }
  if (obj.companyName && obj.positionName) {
    results.push({ company: obj.companyName, title: obj.positionName });
  }
  if (obj.companyName && obj.title) {
    results.push({ company: obj.companyName, title: obj.title });
  }
  const title = obj.jobTitle || obj.recruitTitle || obj.noticeTitle || obj.positionTitle;
  if (typeof title === "string") {
    const company = obj.companyName || obj.company || obj.corpName || obj.organizationName;
    if (typeof company === "string") results.push({ company, title });
  }
  if (typeof obj.title === "string" && typeof obj.name === "string" && JOB_PATTERN.test(obj.title)) {
    results.push({ company: obj.name, title: obj.title });
  }
  for (const val of Object.values(obj)) {
    if (Array.isArray(val)) {
      for (const item of val) results.push(...findJobPostings(item, depth + 1));
    } else if (val && typeof val === "object") {
      results.push(...findJobPostings(val, depth + 1));
    }
  }
  return results;
}

function decodeHtml(text) {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#x22;/gi, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function dedupeCandidates(candidates) {
  const seen = new Set();
  const result = [];
  for (const candidate of candidates) {
    const key = `${candidate.company}|${candidate.title}|${candidate.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

function findCompanyInContext(lines, titleIdx) {
  for (let i = titleIdx - 1; i >= Math.max(0, titleIdx - 10); i--) {
    const candidate = lines[i];
    if (!candidate || candidate.length < 2 || candidate.length > 40) continue;
    if (isGenericCompanyLabel(candidate)) continue;
    if (isNoiseLine(candidate)) continue;
    if (/[.!?]$/.test(candidate)) continue;
    if (/^\d+$/.test(candidate)) continue;
    if (candidate.split(/\s+/).length > 5) continue;
    if (!/[가-힣A-Za-z]/.test(candidate)) continue;
    // Doesn't look like a job posting line itself
    if (JOB_PATTERN.test(candidate)) continue;
    return candidate;
  }
  return "";
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "\n")
    .replace(/<\/(div|li|p|tr|h1|h2|h3|h4|a|button|span)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');
}

function normalizeWhitespace(value) {
  return value.replace(/\s+/g, " ").trim();
}

function guessTitle(line) {
  const trimmed = normalizeWhitespace(line);
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

function inferCompanyName(title, target) {
  if (target.fixedCompany) return target.fixedCompany;

  const cleanTitle = normalizeWhitespace(title);
  const bracket = cleanTitle.match(/^\[([^\]]{2,40})\]/);
  if (bracket && !isGenericCompanyLabel(bracket[1])) return bracket[1].trim();

  const leadingKeywords = [
    " \uc0ac\uc5c5 \uae30\ud68d",
    " \uc0ac\uc5c5\uae30\ud68d",
    " \uc0c1\ud488 \uae30\ud68d",
    " \uc0c1\ud488\uae30\ud68d",
    " \uc11c\ube44\uc2a4 \uae30\ud68d",
    " \uc11c\ube44\uc2a4\uae30\ud68d",
    " \uc804\ub7b5",
    " Growth",
    " PM",
    " PO",
    " \uc81c\ud734",
    " \ud30c\ud2b8\ub108",
    " \ucf58\ud150\uce20"
  ];
  const keywordIndex = leadingKeywords
    .map((keyword) => cleanTitle.indexOf(keyword))
    .filter((index) => index > 1 && index <= 40)
    .sort((a, b) => a - b)[0];
  if (keywordIndex) {
    const prefix = cleanTitle.slice(0, keywordIndex).replace(/[|&\-·\s]+$/g, "").trim();
    if (prefix.length >= 2 && !isGenericCompanyLabel(prefix)) return prefix;
  }

  const leading = cleanTitle.match(/^([\uac00-\ud7a3A-Za-z0-9&().\-\s]{2,30})\s+(?:\uc0ac\uc5c5|\uc0c1\ud488|\uc11c\ube44\uc2a4|\ube0c\ub79c\ub4dc|Growth|PM|PO|\uc804\ub7b5|\uc81c\ud734|\ud30c\ud2b8\ub108|\ucee4\uba38\uc2a4|\ucf58\ud150\uce20)/i);
  if (leading && !isGenericCompanyLabel(leading[1])) return leading[1].trim();

  const sourceCompany = normalizeSourceCompany(target.company);
  if (isAggregatorSource(sourceCompany)) return "";
  return sourceCompany || target.company;
}

function normalizeSourceCompany(company) {
  return String(company || "")
    .replace(/\s+-\s+(Business Planning|Partnership|Product Planning|Growth|Large Business Strategy)$/i, "")
    .trim();
}

function isGenericCompanyLabel(value) {
  const clean = String(value || "").trim();
  if (/^(NOW|NEW)$/i.test(clean)) return true;
  const genericTerms = [
    "\uacbd\ub825",
    "\uc815\uaddc\uc9c1",
    "\uacc4\uc57d\uc9c1",
    "\uc778\ud134",
    "\uc2e0\uc785",
    "\ucc44\uc6a9",
    "\ubaa8\uc9d1",
    "\uc5c5\uacc4",
    "\uad6d\ub0b4",
    "\ub300\uae30\uc5c5",
    "\uc911\uacac\uae30\uc5c5",
    "\ubcf8\uc0ac"
  ];
  return genericTerms.some((term) => clean.includes(term));
}

function isAggregatorSource(company) {
  return /^(Saramin|Catch|Wanted|Remember)\b/i.test(String(company || "").trim());
}

function scoreJob(candidate, keywordConfig) {
  const haystack = `${candidate.company} ${candidate.title} ${candidate.snippet}`;
  const matchedKeywords = [];
  let score = 0;

  if (candidate.targetTier === 1) score += 25;
  if (candidate.targetTier === 2) score += 15;
  const trustCompanySizeTags = !isAggregatorSource(candidate.source) || candidate.targetCompanyVerified;
  if (trustCompanySizeTags && candidate.targetTags.includes("\ub300\uae30\uc5c5")) {
    score += 14;
    matchedKeywords.push("\ub300\uae30\uc5c5");
  }
  if (trustCompanySizeTags && candidate.targetTags.includes("\uc911\uacac\uae30\uc5c5")) {
    score += 8;
    matchedKeywords.push("\uc911\uacac\uae30\uc5c5");
  }
  if (new RegExp("\\uacbd\\ub825|Experienced|Career", "i").test(haystack)) score += 20;
  if (new RegExp("\\uc815\\uaddc|Permanent", "i").test(haystack)) score += 8;

  for (const item of keywordConfig.include) {
    if (containsKeyword(haystack, item.keyword)) {
      score += item.score;
      matchedKeywords.push(item.keyword);
    }
  }

  for (const item of keywordConfig.exclude) {
    if (containsKeyword(haystack, item.keyword)) {
      score += item.score;
      matchedKeywords.push(`-${item.keyword}`);
    }
  }

  return {
    id: stableId(`${candidate.source}|${candidate.title}|${candidate.url}`),
    company: candidate.company,
    title: candidate.title,
    url: candidate.url,
    source: candidate.source,
    score,
    matchedKeywords: [...new Set(matchedKeywords)],
    snippet: candidate.snippet
  };
}

function isLargeCompanyCandidate(candidate) {
  const haystack = `${candidate.company} ${candidate.source} ${candidate.title || ""}`;
  return /대기업|그룹사|계열사|삼성|Samsung|SK텔레콤|SKT|SK C&C|SK플래닛|LG|KT|현대|Hyundai|기아|Kia|CJ|롯데|Lotte|신세계|Shinsegae|NAVER|네이버|카카오|Kakao|쿠팡|Coupang|토스|Toss|11Street|11번가|신한|Shinhan|하나|Hana|KB금융|한화|Hanwha|우아한|Baemin|야놀자|Yanolja|무신사|Musinsa|당근|Daangn|컬리|Kurly/i.test(haystack);
}

const JOB_INTEREST_PROFILE = `사용자는 사업기획, 상품기획, 제휴/파트너십, Business Development, Growth PM,
B2C 홈페이지·웹서비스 운영, 구독형 BM·멤버십 사업 운영, 구독 서비스 사업 담당 직무의 "경력직" 포지션에 관심이 있다.
KT·LGU+ 제휴, 구독 서비스 이용률, CRM, 고객 활성화와 유지 지표를 기획·운영·분석한 경험이 있다.
단순 전산/인프라/시설 운영은 B2C 서비스 운영으로 보지 않는다.
신입/인턴/계약직/영업·상담/개발자·디자이너 직군, 그리고 회사 소개·채용 안내·이용약관 같은
네비게이션 텍스트가 공고 제목으로 잘못 긁힌 경우는 관심 대상이 아니다.`;

// Keyword scoring is a blunt instrument (it can't tell "신입 채용 후 경력 전환"
// apart from an actual 경력 posting, or a nav-link fragment from a real title).
// This is a second, LLM-based pass over the small shortlist that already cleared
// the keyword bar, to cut false positives before they hit Telegram. It fails
// open: any missing key/network/parse error just returns jobs untouched so a
// flaky API call never blocks real alerts.
async function refineWithLLM(jobs) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || jobs.length === 0) return jobs;

  const model = process.env.JOB_ALERTS_LLM_MODEL || "claude-haiku-4-5-20251001";
  const payload = jobs.map((job, index) => ({
    index,
    company: job.company,
    title: job.title,
    snippet: (job.snippet || "").slice(0, 200)
  }));

  const prompt = `${JOB_INTEREST_PROFILE}

아래는 키워드 매칭으로 1차로 걸러진 채용 공고 후보 목록이다 (JSON).
각 항목에 대해 실제로 사용자 관심사에 맞는 경력직 공고인지 판단하라.

${JSON.stringify(payload, null, 2)}

각 항목마다 아래 형식의 객체로 이루어진 JSON 배열만 출력하라. 다른 텍스트는 출력하지 마라.
[{"index": 0, "relevant": true, "score": 0-100, "reason": "10자 내외 한줄 이유"}, ...]`;

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }]
      })
    });

    if (!response.ok) {
      console.warn(`[LLM SKIP] Anthropic API HTTP ${response.status}: ${await response.text()}`);
      return jobs;
    }

    const data = await response.json();
    const text = data.content?.map((block) => block.text || "").join("") || "";
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      console.warn("[LLM SKIP] no JSON array found in response");
      return jobs;
    }

    const verdicts = JSON.parse(jsonMatch[0]);
    const byIndex = new Map(verdicts.map((v) => [v.index, v]));

    return jobs.map((job, index) => {
      const verdict = byIndex.get(index);
      if (!verdict) return job;
      return {
        ...job,
        llmRelevant: Boolean(verdict.relevant),
        llmScore: Number(verdict.score),
        llmReason: String(verdict.reason || "").slice(0, 80)
      };
    });
  } catch (error) {
    console.warn(`[LLM SKIP] ${error instanceof Error ? error.message : String(error)}`);
    return jobs;
  }
}

function containsKeyword(text, keyword) {
  if (/^[A-Za-z0-9]{2,3}$/.test(keyword)) {
    return new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(keyword)}([^A-Za-z0-9]|$)`, "i").test(text);
  }
  return text.toLocaleLowerCase("ko-KR").includes(keyword.toLocaleLowerCase("ko-KR"));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNoiseLine(line) {
  const noisePatterns = [
    /^NAVER Careers?$/i,
    /^Hyundai Motor Company Careers/i,
    /^(\uc0ac\uc5c5\uae30\ud68d|\uc81c\ud734|Growth PM)$/i,
    /\ube45\uc2a4\ube44\uac00 \uc774\uac83\uae4c\uc9c0 \ud55c\ub2e4\uace0/i,
    /(\uac80\uc0c9\uacb0\uacfc|\uac80\uc0c9 \uacb0\uacfc|\ud1b5\ud569\uac80\uc0c9|\ucd1d [0-9,]+\uac74)/i,
    /(\ucc44\uc6a9\ud50c\ub7ab\ud3fc|\uc774\uc9c1|Onboarding|Search|Meta|Next\.js|Webpack)/i,
    /(\uc9c1\ubb34, \ud68c\uc0ac|\ud68c\uc0ac, \uc9c0\uc5ed|\uc5f0\ubd09\uc815\ubcf4|\uc774\ub825\uc11c|\uba74\uc811\uc81c\uc548)/i,
    /Careers?\s*(약관|Privacy|Policy|Login|FAQ)/i,
    /(개인정보|처리방침|Copyright|©|로그인|회원가입|FAQ|Q&A)/i,
    /(게시될 예정|현황을 확인|채용공고 보러가기|지원하러 가기)/i,
    /(\uafc0\ud301|\uc778\ud130\ubdf0|\ube0c\ub79c\ub4dc|\ud06c\ub9ac\uc5d0\uc774\ud130|\ube14\ub85c\uadf8|\uc11c\ub9c9)/i,
    /(진행중인 채용공고가 없습니다|관심 채용 공고|관심공고|채용공고 목록|오늘의 .*채용|채용서류반환청구)/i,
    /(인재채용 .*사이트|선택한 국가의 인재채용|신세계 채용시스템|경력사항 \(\d+\))/i,
    /(Take a look into our daily lives|Hyundai Motor Company Careers)/i,
    /^(Jobs|Culture|Benefits|Work Space|Login|FAQ|Introduction)$/i,
    /^(LG Careers|SK Careers|Jobs < SK Careers|Samsung Careers|기업 서비스)$/i,
    /^(Business Development|Corporate Development|Partner Growth Support)$/i
  ];
  return noisePatterns.some((pattern) => pattern.test(line));
}

function dedupeJobs(jobs) {
  const byId = new Map();
  for (const job of jobs) {
    const existing = byId.get(job.id);
    if (!existing || job.score > existing.score) byId.set(job.id, job);
  }
  return [...byId.values()];
}

function isLargeCompanyJob(job) {
  const companySource = `${job.company} ${job.source}`;
  const title = String(job.title || "");
  if (isNoiseLine(title)) return false;
  const majorCompanyPattern = /삼성|Samsung|SK텔레콤|SKT|SK C&C|SK플래닛|LG|KT|현대|Hyundai|기아|Kia|CJ|롯데|Lotte|신세계|Shinsegae|NAVER|네이버|카카오|Kakao|쿠팡|Coupang|토스|Toss|11Street|11번가|신한|Shinhan|하나|Hana|KB금융|한화|Hanwha|우아한|Baemin|야놀자|Yanolja|무신사|Musinsa|당근|Daangn|컬리|Kurly/i;
  if (majorCompanyPattern.test(`${companySource} ${title}`)) return true;
  if (/대기업|그룹사|계열사/i.test(title) && /사업|서비스|상품|제휴|전략|기획|CRM|마케팅|PM|PO|Growth|Business/i.test(title)) return true;
  return false;
}

function isRecruitingAgencyNoise(job) {
  const company = String(job.company || "");
  const title = String(job.title || "");
  if (/서치|헤드헌|파트너스|컨설팅|커리어|인재|리크루트|잡|HR|써치|Search|Recruit/i.test(company)) {
    return !/삼성|SK|LG|KT|현대|기아|CJ|롯데|신세계|네이버|카카오|쿠팡|토스|신한|하나|KB|한화|대기업|그룹사|계열사/i.test(title);
  }
  return false;
}

function hasLargeSummaryRoleFit(job) {
  const haystack = `${job.title} ${job.snippet || ""}`;
  return /사업기획|상품기획|서비스기획|플랫폼기획|서비스운영|사업운영|사업개발|홈페이지 운영|웹사이트 운영|사이트운영|B2C|D2C|Subscription|Product Manager|Business Operations|Business Planning|Business Strategy|Business Development|제휴|파트너십|파트너|신사업|신규사업|Growth|PM|PO|전략|사업전략|전략기획|구독|멤버십|플랫폼|B2B|B2BC|콘텐츠|커머스|핀테크|데이터 분석|CRM|마케팅기획|캠페인|프로모션/i.test(haystack);
}

function stableId(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function formatListMessages(jobs, errors) {
  const now = formatKstDateTime(new Date().toISOString());
  const header = `[채용 알림] ${now} 기준 매칭 목록 (${jobs.length}건)`;

  if (jobs.length === 0) {
    const msg = [header, "", "현재 조건에 맞는 공고 없음"];
    if (errors.length > 0) msg.push("", `수집 실패: ${errors.length}개 사이트`);
    return [msg.join("\n")];
  }

  const chunks = [];
  let current = [header, ""];

  for (const [i, job] of jobs.entries()) {
    const sourceLine = job.source && job.source !== job.company ? ` (${job.source})` : "";
    const block = [
      `${i + 1}. ${job.company}${sourceLine}`,
      `   ${job.title}`,
      `   ${job.url}`,
      ""
    ];

    if ([...current, ...block].join("\n").length > 3200 && current.length > 2) {
      chunks.push(current.join("\n").slice(0, 3900));
      current = [`${header} (계속)`, "", ...block];
    } else {
      current.push(...block);
    }
  }

  if (errors.length > 0) {
    const footerLine = `수집 실패: ${errors.length}개 사이트`;
    if ([...current, footerLine].join("\n").length > 3800) {
      chunks.push(current.join("\n").slice(0, 3900));
      current = [footerLine];
    } else {
      current.push(footerLine);
    }
  }

  chunks.push(current.join("\n").slice(0, 3900));
  return chunks;
}

function formatLargeSummaryMessages(jobs, errors, detected) {
  const now = formatKstDateTime(new Date().toISOString());
  const header = [
    `[대기업 경력직 스캔] ${now}`,
    `대기업 후보 ${jobs.length}건 / 전체 감지 ${detected}건`
  ];
  const visibleJobs = jobs.slice(0, 40);
  const chunks = [];
  let current = [];

  for (const [i, job] of visibleJobs.entries()) {
    const sourceLine = job.source && job.source !== job.company ? ` (${job.source})` : "";
    const block = [
      `${i + 1}. ${job.company}${sourceLine}`,
      `   ${job.title}`,
      `   점수 ${job.score} / 키워드 ${job.matchedKeywords?.slice(0, 8).join(", ") || "-"}`,
      `   ${job.url}`,
      ""
    ];

    if ([...current, ...block].join("\n").length > 3200 && current.length > 0) {
      chunks.push(current);
      current = [];
    }
    current.push(...block);
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length === 0) chunks.push(["조건에 맞는 대기업 경력직 후보 없음"]);

  const footer = [];
  if (jobs.length > visibleJobs.length) footer.push(`외 ${jobs.length - visibleJobs.length}건 생략`);
  if (errors.length > 0) footer.push(`수집 실패: ${errors.length}개 사이트`);
  if (footer.length > 0) chunks[chunks.length - 1].push("", ...footer);

  return chunks.map((chunk, index) => [
    `${header[0]} (${index + 1}/${chunks.length})`,
    header[1],
    "",
    ...chunk
  ].join("\n").slice(0, 3900));
}

function formatTelegramMessage(jobs, errors) {
  const lines = [
    `[${u("acbd b825 c9c1 0020 cc44 c6a9 0020 c54c b9bc")}] ${u("c2e0 addc 0020 d6c4 bcf4")} ${jobs.length}${u("ac74")}`,
    ""
  ];

  for (const job of jobs) {
    lines.push(`${job.company} | ${job.title}`);
    if (job.source && job.source !== job.company) lines.push(`Source: ${job.source}`);
    lines.push(`${u("c810 c218")}: ${job.score} / ${u("d0a4 c6cc b4dc")}: ${job.matchedKeywords.slice(0, 8).join(", ") || "-"}`);
    lines.push(job.url);
    if (job.snippet && job.snippet !== job.title) lines.push(`${u("c694 c57d")}: ${job.snippet.slice(0, 160)}`);
    if (job.llmReason) lines.push(`AI: ${job.llmReason}`);
    lines.push("");
  }

  if (errors.length > 0) {
    lines.push(`${u("c218 c9d1 0020 c2e4 d328")}: ${errors.length}${u("ac1c 0020 c0ac c774 d2b8")}`);
  }

  return lines.join("\n").slice(0, 3900);
}

function formatSummaryMessages({ jobs, errors, period, kind, detected, newJobs }) {
  const label = kind === "yesterday" ? "Previous day" : "Today";
  const header = [
    `[Job Alerts] ${label} batch (${period.label} KST)`,
    `New matched jobs: ${jobs.length} (score >= ${dailySummaryScore})`,
    `Current crawl: detected ${detected}, newly stored ${newJobs}`
  ];

  const visibleJobs = jobs.slice(0, 60);
  const chunks = [];
  let current = [];

  for (const [index, job] of visibleJobs.entries()) {
    const block = [
      `${index + 1}. ${job.company} | ${job.title}`,
      job.source && job.source !== job.company ? `Source: ${job.source}` : "",
      `Score: ${job.score} / First seen: ${formatKstDateTime(job.firstDetectedAt)}`,
      `Keywords: ${job.matchedKeywords?.slice(0, 8).join(", ") || "-"}`,
      job.url,
      job.snippet && job.snippet !== job.title ? `Summary: ${job.snippet.slice(0, 140)}` : "",
      ""
    ].filter((line) => line !== "");

    if ([...current, ...block].join("\n").length > 3200 && current.length > 0) {
      chunks.push(current);
      current = [];
    }
    current.push(...block);
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length === 0) chunks.push([]);

  const footer = [];
  if (jobs.length > visibleJobs.length) {
    footer.push(`More: ${jobs.length - visibleJobs.length} jobs omitted.`);
  }
  if (errors.length > 0) {
    footer.push(`Crawl errors: ${errors.length} sites`);
  }
  if (footer.length > 0) {
    const last = chunks[chunks.length - 1];
    if ([...last, "", ...footer].join("\n").length > 3200) {
      chunks.push(footer);
    } else {
      last.push("", ...footer);
    }
  }

  return chunks.map((chunk, index) => [
    `${header[0]} (${index + 1}/${chunks.length})`,
    ...header.slice(1),
    "",
    ...chunk
  ].join("\n").slice(0, 3900));
}

function getKstPeriod(dayOffset) {
  const nowKst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  nowKst.setUTCDate(nowKst.getUTCDate() + dayOffset);
  const year = nowKst.getUTCFullYear();
  const month = nowKst.getUTCMonth();
  const date = nowKst.getUTCDate();
  const startUtc = new Date(Date.UTC(year, month, date) - 9 * 60 * 60 * 1000);
  const endUtc = new Date(startUtc.getTime() + 24 * 60 * 60 * 1000);
  const label = `${year}-${String(month + 1).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
  return { label, startUtc, endUtc };
}

function formatKstDateTime(value) {
  if (!value) return "-";
  const date = new Date(new Date(value).getTime() + 9 * 60 * 60 * 1000);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const h = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${h}:${min} KST`;
}

function u(hexCodes) {
  return hexCodes.split(/\s+/).map((hex) => String.fromCharCode(Number.parseInt(hex, 16))).join("");
}

function hasTelegramConfig() {
  if (process.env.TELEGRAM_VIA_GITHUB === "1") {
    return Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN);
  }
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

async function sendTelegram(text) {
  if (process.env.TELEGRAM_VIA_GITHUB === "1") {
    return sendViaGitHub(text);
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required. Copy .env.example to .env and fill them.");
  }

  const payload = JSON.stringify({
    chat_id: chatId,
    text,
    disable_web_page_preview: true
  });
  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Telegram HTTP ${response.status}: ${body}`);
    }
  } catch (fetchError) {
    try {
      const telegramCurlArgs = ["-L", "--silent", "--show-error", "--max-time", "20"];
      if (process.platform === "win32") telegramCurlArgs.push("--ssl-no-revoke");
      telegramCurlArgs.push(
        "-H",
        "content-type: application/json",
        "-d",
        payload,
        url
      );
      await execFileAsync(CURL_BIN, telegramCurlArgs, {
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
        windowsHide: true
      });
    } catch (curlError) {
      const fetchMessage = fetchError instanceof Error ? fetchError.message : String(fetchError);
      const curlMessage = curlError instanceof Error ? curlError.message : String(curlError);
      throw new Error(`Telegram send failed: ${fetchMessage}; curl failed: ${curlMessage}`);
    }
  }
}

async function sendViaGitHub(text) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const repo = process.env.GITHUB_RELAY_REPO || "unpackM/cgv-telegram-relay";
  const workflow = process.env.GITHUB_RELAY_WORKFLOW || "send-telegram.yml";
  if (!token) {
    throw new Error("GITHUB_TOKEN or GH_TOKEN is required for TELEGRAM_VIA_GITHUB=1.");
  }

  const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: "POST",
    headers: {
      "accept": "application/vnd.github+json",
      "authorization": `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "job-alerts"
    },
    body: JSON.stringify({
      ref: "main",
      inputs: { text }
    })
  });

  if (response.status !== 204) {
    throw new Error(`GitHub relay HTTP ${response.status}: ${await response.text()}`);
  }

  console.log(`[GITHUB RELAY] dispatched ${repo}/${workflow}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the AI evaluation: sends every frame of the private dataset to
 * POST /api/identify-frame and scores the answers with metrics.ts.
 *
 *   node src/ai-eval/run.ts
 *
 * Settings come from the environment (see docs/ai-quality.md):
 *   EVAL_DATASET_DIR  folder with manifest.json and the frames (the private repo, checked out)
 *   EVAL_KEY          the server's evaluation key, sent as X-Eval-Key
 *   BASE_URL          the app under test (default http://localhost:3000), never production
 *   EVAL_MODE         standard (default) | deep | pro
 *   EVAL_LIMIT        only the first N cases, for a cheap trial run
 *   EVAL_CONCURRENCY  frames in flight at once (default 2)
 *   EVAL_OUT          output folder (default eval-out)
 *
 * Writes eval-results.json (one row per frame) and eval-report.json (the
 * metrics), prints a Markdown summary and appends it to $GITHUB_STEP_SUMMARY.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { z } from "zod";
import { evaluate, isTop1, isTop3, percentile } from "./metrics.ts";
import type { EvalAnswer, EvalCase, EvalReport } from "./metrics.ts";

const manifestSchema = z.object({
  version: z.literal(1),
  cases: z
    .array(
      z.object({
        id: z.string().min(1),
        image: z.string().min(1),
        expected: z.object({
          title: z.string().min(1),
          year: z.number().int().optional(),
          imdbId: z.string().optional(),
          aliases: z.array(z.string()).optional(),
        }),
        type: z.enum(["movie", "series", "anime"]),
        difficulty: z.enum(["easy", "medium", "hard"]),
        source: z.enum(["screenshot", "photo-of-screen"]),
      }),
    )
    .min(1),
});
type ManifestCase = z.infer<typeof manifestSchema>["cases"][number];

/** Only the fields the scorer needs; the server sends more. */
const answerSchema = z.looseObject({
  recognized: z.boolean(),
  title: z.string().optional(),
  original_title: z.string().optional(),
  year: z.number().optional(),
  confidence: z.number(),
  tier: z.string().optional(),
  alternates: z
    .array(
      z.looseObject({
        title: z.string(),
        original_title: z.string().optional(),
        year: z.number().optional(),
      }),
    )
    .optional(),
});

const modes = ["standard", "deep", "pro"] as const;
type Mode = (typeof modes)[number];

const env = process.env;
const config = {
  datasetDir: resolve(required("EVAL_DATASET_DIR")),
  evalKey: required("EVAL_KEY"),
  baseUrl: (env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  mode: parseMode(env.EVAL_MODE ?? "standard"),
  limit: env.EVAL_LIMIT ? Number(env.EVAL_LIMIT) : Infinity,
  concurrency: Math.max(1, Number(env.EVAL_CONCURRENCY ?? 2)),
  outDir: resolve(env.EVAL_OUT ?? "eval-out"),
};

/** The server gives a scan 90 s; anything past this is a hung request. */
const REQUEST_TIMEOUT_MS = 150_000;
/** Google's overload (503) and our quota (429) pass; one retry after a pause. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_PAUSE_MS = 15_000;

function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function parseMode(value: string): Mode {
  if ((modes as readonly string[]).includes(value)) return value as Mode;
  throw new Error(`EVAL_MODE must be one of ${modes.join(", ")}, got "${value}"`);
}

const mimeTypes: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

interface ScanOutcome {
  answer: EvalAnswer;
  tier?: string;
  error?: string;
  attempts: number;
}

async function scan(c: ManifestCase): Promise<ScanOutcome> {
  const file = join(config.datasetDir, c.image);
  const body = JSON.stringify({
    imageBase64: (await readFile(file)).toString("base64"),
    mimeType: mimeTypes[extname(file).toLowerCase()] ?? "image/jpeg",
    locale: "en",
    platform: "eval",
    mode: config.mode === "deep" ? "deep" : "standard",
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Eval-Key": config.evalKey,
  };
  if (config.mode === "pro") headers["X-Eval-As"] = "pro";

  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(`${config.baseUrl}/api/identify-frame`, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - started;
      const text = await res.text();
      if (res.ok) {
        const parsed = answerSchema.safeParse(JSON.parse(text));
        if (!parsed.success) throw new Error(`unexpected answer: ${parsed.error.message}`);
        const a = parsed.data;
        if (a.isDemo === true)
          throw new Error("the server is in demo mode (no Gemini key): nothing to measure");
        // Without a valid key a server that doesn't require sign-in treats the call as an
        // anonymous one and runs the old deep path: the run would measure the wrong search.
        if (config.mode === "standard" && a.tier !== "standard") {
          throw new Error(`fatal: asked for standard, got tier "${String(a.tier)}": X-Eval-Key not accepted`);
        }
        return {
          answer: {
            caseId: c.id,
            recognized: a.recognized,
            title: a.title,
            original_title: a.original_title,
            year: a.year,
            confidence: a.confidence,
            alternates: a.alternates,
            latencyMs,
          },
          tier: a.tier,
          attempts: attempt,
        };
      }
      if (res.status === 401) throw new Error("401: EVAL_KEY doesn't match the server's");
      lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      if (!RETRY_STATUSES.has(res.status)) break;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // A wrong key or demo mode would fail every frame the same way: stop at once.
      if (message.startsWith("401") || message.includes("demo mode") || message.startsWith("fatal")) throw e;
      lastError = message;
    }
    if (attempt === 1) await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
  }
  // A scan that failed counts as a miss: the user would have got no answer either.
  return {
    answer: { caseId: c.id, recognized: false, confidence: 0, latencyMs: 0 },
    error: lastError,
    attempts: 2,
  };
}

/** Runs `worker` over `items` with at most `limit` in flight, keeping the order of results. */
async function mapPool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(lanes);
  return results;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function summary(report: EvalReport, rows: ResultRow[], errors: number): string {
  const groups = (g: EvalReport["byType"]) =>
    Object.entries(g)
      .map(([k, v]) => `| ${k} | ${v.total} | ${pct(v.top1)} |`)
      .join("\n");
  const misses = rows
    .filter((r) => !r.top1)
    .map((r) => {
      const got = r.error
        ? `error: ${r.error.slice(0, 80)}`
        : r.answer.recognized
          ? `${r.answer.title ?? "?"} (${r.answer.year ?? "?"}), ${r.answer.confidence}%`
          : `not recognized, ${r.answer.confidence}%`;
      return `| ${r.id} | ${r.difficulty} | ${r.expected.title} (${r.expected.year ?? "?"}) | ${got} | ${r.top3 ? "yes" : "no"} |`;
    })
    .join("\n");
  return `## AI eval: ${config.mode} mode, ${report.total} frames

| Metric | Value |
| --- | --- |
| Top-1 | ${pct(report.top1)} |
| Top-3 | ${pct(report.top3)} |
| Confident errors (75%+) | ${pct(report.confidentErrorRate)} |
| Calibration error (ECE) | ${report.expectedCalibrationError.toFixed(3)} |
| Latency p50 / p95 | ${sec(report.latency.p50)} / ${sec(report.latency.p95)} |
| Failed requests | ${errors} |

| Type | Frames | Top-1 |
| --- | --- | --- |
${groups(report.byType)}

| Difficulty | Frames | Top-1 |
| --- | --- | --- |
${groups(report.byDifficulty)}
${misses ? `\n### Misses\n\n| Frame | Difficulty | Expected | Answer | In top-3 |\n| --- | --- | --- | --- | --- |\n${misses}\n` : ""}`;
}

interface ResultRow {
  id: string;
  type: EvalCase["type"];
  difficulty: EvalCase["difficulty"];
  source: ManifestCase["source"];
  expected: ManifestCase["expected"];
  answer: EvalAnswer;
  tier?: string;
  top1: boolean;
  top3: boolean;
  error?: string;
  attempts: number;
}

async function main() {
  const manifestPath = join(config.datasetDir, "manifest.json");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  const cases = manifest.cases.slice(0, config.limit);
  console.log(`Evaluating ${cases.length} frames against ${config.baseUrl} in ${config.mode} mode`);

  const startedAt = new Date().toISOString();
  const rows = await mapPool(cases, config.concurrency, async (c, i): Promise<ResultRow> => {
    const outcome = await scan(c);
    const row: ResultRow = {
      id: c.id,
      type: c.type,
      difficulty: c.difficulty,
      source: c.source,
      expected: c.expected,
      answer: outcome.answer,
      tier: outcome.tier,
      top1: isTop1(c, outcome.answer),
      top3: isTop3(c, outcome.answer),
      error: outcome.error,
      attempts: outcome.attempts,
    };
    const verdict = row.error ? "ERROR" : row.top1 ? "ok" : row.top3 ? "top-3" : "miss";
    console.log(
      `[${i + 1}/${cases.length}] ${c.id}: ${verdict} (${row.answer.title ?? "-"}, ${row.answer.confidence}%, ${sec(row.answer.latencyMs)})`,
    );
    return row;
  });

  // Failed scans are scored as misses but kept out of latency: they have none.
  const report = evaluate(
    cases,
    rows.map((r) => r.answer),
  );
  const answered = rows.filter((r) => !r.error).map((r) => r.answer.latencyMs);
  report.latency = { p50: percentile(answered, 50), p95: percentile(answered, 95) };
  const errors = rows.filter((r) => r.error).length;

  await mkdir(config.outDir, { recursive: true });
  const meta = {
    mode: config.mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    frames: cases.length,
    errors,
  };
  await writeFile(join(config.outDir, "eval-results.json"), JSON.stringify({ ...meta, rows }, null, 2));
  await writeFile(join(config.outDir, "eval-report.json"), JSON.stringify({ ...meta, ...report }, null, 2));

  const text = summary(report, rows, errors);
  console.log(`\n${text}`);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);

  // Too many failed requests means the run measured the infrastructure, not the AI.
  if (errors > cases.length / 4) {
    console.error(`${errors} of ${cases.length} requests failed: the run is not a valid measurement`);
    process.exitCode = 1;
  }
}

await main();

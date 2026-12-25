/**
 * Compares the latest evaluation with the baseline and fails on a regression.
 *
 *   node src/ai-eval/compare.ts [report] [baseline]
 *
 * Defaults: eval-out/eval-report.json against tests/ai-eval/baseline.json.
 * No baseline yet → prints a note and passes (the first good run becomes it).
 * Exit code 1 when top-1 dropped more than 5 points (metrics.ts isRegression).
 * Appends a line to $GITHUB_STEP_SUMMARY and writes `regression=true|false`
 * to $GITHUB_OUTPUT, so the workflow can open an issue.
 */
import { appendFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isRegression } from "./metrics.ts";
import type { EvalReport } from "./metrics.ts";

type StoredReport = EvalReport & { mode?: string; startedAt?: string };

const [reportPath = "eval-out/eval-report.json", baselinePath = "tests/ai-eval/baseline.json"] =
  process.argv.slice(2);

const read = async (path: string) => JSON.parse(await readFile(path, "utf8")) as StoredReport;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

async function main() {
  const current = await read(reportPath);
  let line: string;
  let regression = false;

  if (!existsSync(baselinePath)) {
    line = `No baseline yet (${baselinePath}). Top-1 ${pct(current.top1)}: if this run looks right, commit its eval-report.json as the baseline.`;
  } else {
    const baseline = await read(baselinePath);
    if (baseline.mode && current.mode && baseline.mode !== current.mode) {
      line = `Baseline is for ${baseline.mode} mode, this run is ${current.mode}: not compared.`;
    } else {
      regression = isRegression(current, baseline);
      const delta = ((current.top1 - baseline.top1) * 100).toFixed(1);
      line = `${regression ? "REGRESSION" : "OK"}: top-1 ${pct(current.top1)} vs baseline ${pct(baseline.top1)} (${delta} points, limit -5) from ${baseline.startedAt?.slice(0, 10) ?? "unknown date"}.`;
    }
  }

  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n**Baseline:** ${line}\n`);
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `regression=${String(regression)}\n`);
  if (regression) process.exitCode = 1;
}

await main();

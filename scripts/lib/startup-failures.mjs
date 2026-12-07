// 起動に失敗した実行（startup_failure）を拾う。ジョブが 1 つも作られずログも残らないため、通常の failure 集計や heal-on-failure では見えない。
// 2026-12-02 に GitHub が公開リポジトリで pull_request_target を既定でブロックした際、生成 PR の検証が 4 日間止まっても気づけなかった。
export function summarizeStartupFailures(runs, { now = Date.now(), windowHours = 72 } = {}) {
  const since = now - windowHours * 3600 * 1000;
  const recent = (runs ?? []).filter(
    (run) => run?.conclusion === "startup_failure" && new Date(run.createdAt).getTime() >= since,
  );
  const byWorkflow = new Map();
  for (const run of recent) {
    const entry = byWorkflow.get(run.name) ?? { name: run.name, events: new Set(), count: 0, latest: run.createdAt };
    entry.count += 1;
    entry.events.add(run.event ?? "?");
    if (run.createdAt > entry.latest) entry.latest = run.createdAt;
    byWorkflow.set(run.name, entry);
  }
  return [...byWorkflow.values()].map((entry) => ({
    name: entry.name,
    count: entry.count,
    events: [...entry.events].sort(),
    latest: entry.latest,
    likelyPullRequestTargetBlock: entry.events.has("pull_request_target"),
  }));
}

export function startupFailureLines(summary, windowHours = 72) {
  if (!summary.length) return [];
  const lines = [`## 起動に失敗した実行（直近 ${windowHours} 時間）`, ""];
  lines.push("ジョブが作られずログも残らない失敗です（startup_failure）。ワークフローの YAML ではなく、Actions 側の制限が原因のことがあります。");
  lines.push("");
  for (const item of summary) {
    lines.push(`- ${item.name}: ${item.count} 回（${item.events.join(", ")}、最新 ${item.latest.slice(0, 16).replace("T", " ")} UTC）`);
  }
  if (summary.some((item) => item.likelyPullRequestTargetBlock)) {
    lines.push("");
    lines.push("- `pull_request_target` で起動に失敗しています。公開リポジトリでは 2026-12-02 から既定でブロックされるため、リポジトリの Actions ポリシーで許可が必要です。`config/actions-policy.json` を README の手順で適用してください。");
  }
  lines.push("");
  return lines;
}

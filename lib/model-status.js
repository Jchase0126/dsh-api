/**
 * Read-only model health from the gateway's own relay statistics.
 *
 * New API exposes `/api/perf-metrics/summary`: success rate, latency, TPS and
 * hourly success samples are aggregated from real traffic. Reading it never
 * sends an inference request and cannot consume model quota.
 * @module dsh-api/model-status
 */

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function percent(value) {
  const number = finite(value);
  return number === null ? null : Math.min(100, number);
}

/** New API reports percentages in the range 0..100. */
export function statusTone(rate) {
  if (rate === null || rate === undefined) return "none";
  if (rate === 100) return "great";
  if (rate >= 90) return "good";
  if (rate >= 70) return "warn";
  return "bad";
}

export function statusLabel(rate) {
  const tone = statusTone(rate);
  return { great: "流畅", good: "稳定", warn: "波动", bad: "异常", none: "暂无统计" }[tone];
}

function normalizeSeries(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(-24).map((point) => ({
    ts: finite(point?.ts),
    successRate: percent(point?.success_rate),
  }));
}

/** Merge site metrics into the visible catalogue; absent samples stay unknown. */
export function modelStatusResults(payload, models = []) {
  const data = payload?.data ?? payload;
  const metrics = new Map();
  for (const row of Array.isArray(data?.models) ? data.models : []) {
    if (typeof row?.model_name !== "string" || row.model_name === "") continue;
    metrics.set(row.model_name, {
      successRate: percent(row.success_rate),
      avgLatencyMs: finite(row.avg_latency_ms),
      avgTps: finite(row.avg_tps),
      avgTtftMs: finite(row.avg_ttft_ms),
      series: normalizeSeries(row.recent_success_series),
    });
  }
  const recent = data?.recent_success_series;
  for (const [id, points] of recent && typeof recent === "object" ? Object.entries(recent) : []) {
    const row = metrics.get(id);
    if (row) row.series = normalizeSeries(points);
    else metrics.set(id, { successRate: null, avgLatencyMs: null, avgTps: null, avgTtftMs: null, series: normalizeSeries(points) });
  }
  const visible = Array.isArray(models) ? models : [];
  return {
    results: visible.map((model) => {
      const metric = metrics.get(model.id);
      return {
        id: model.id,
        successRate: metric?.successRate ?? null,
        avgLatencyMs: metric?.avgLatencyMs ?? null,
        avgTps: metric?.avgTps ?? null,
        avgTtftMs: metric?.avgTtftMs ?? null,
        series: metric?.series ?? [],
      };
    }),
    windowStart: finite(data?.window_start),
    windowEnd: finite(data?.window_end),
    summary: {
      successRate: percent(data?.summary?.success_rate),
      avgLatencyMs: finite(data?.summary?.avg_latency_ms),
      avgTps: finite(data?.summary?.avg_tps),
    },
  };
}

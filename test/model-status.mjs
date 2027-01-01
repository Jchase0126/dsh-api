import assert from "node:assert/strict";
import { modelStatusResults, statusLabel, statusTone } from "../lib/model-status.js";
import { FakeGateway } from "./fake-world.mjs";
import { NewApiGateway } from "../lib/gateways/newapi/index.js";

let passed = 0;
const ok = (condition, message) => { assert.ok(condition, message); passed += 1; };
const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); passed += 1; };

const models = [{ id: "healthy" }, { id: "degraded" }, { id: "empty" }, { id: "unlisted" }];
const payload = {
  success: true,
  data: {
    window_start: 100,
    window_end: 200,
    summary: { success_rate: 88, avg_latency_ms: 640, avg_tps: 32.5 },
    models: [
      { model_name: "healthy", success_rate: 100, avg_latency_ms: 400, avg_tps: 40, avg_ttft_ms: 80 },
      { model_name: "degraded", success_rate: 62.5, avg_latency_ms: 900, avg_tps: 12, recent_success_series: [
        { ts: 101, success_rate: 100 }, { ts: 102, success_rate: null },
      ] },
    ],
  },
};
const parsed = modelStatusResults(payload, models);
equal(parsed.results.map((row) => row.id), models.map((model) => model.id), "保留目录顺序与未统计模型");
equal(parsed.results[0], {
  id: "healthy", successRate: 100, avgLatencyMs: 400, avgTps: 40, avgTtftMs: 80, series: [],
}, "映射真实调用指标");
equal(parsed.results[1].series, [{ ts: 101, successRate: 100 }, { ts: 102, successRate: null }], "逐小时样本保留空值");
equal(parsed.results[2].successRate, null, "无样本不冒充 0% 成功率");
equal(parsed.results[2].series, [], "无样本不画成功小时");
equal(parsed.summary, { successRate: 88, avgLatencyMs: 640, avgTps: 32.5 }, "站点总体摘要");
equal([parsed.windowStart, parsed.windowEnd], [100, 200], "统计窗口");

equal([statusTone(100), statusTone(99.9), statusTone(90), statusTone(70), statusTone(69.9), statusTone(null)],
  ["great", "good", "good", "warn", "bad", "none"], "成功率颜色阈值");
equal([statusLabel(100), statusLabel(95), statusLabel(75), statusLabel(20), statusLabel(null)],
  ["流畅", "稳定", "波动", "异常", "暂无统计"], "中文状态文案");
equal(modelStatusResults({ data: { models: [{ model_name: "healthy", success_rate: 140 }] } }, [{ id: "healthy" }]).results[0].successRate,
  100, "异常百分数钳制到 100");
equal(modelStatusResults(null, [{ id: "healthy" }]).results[0].successRate, null, "空响应安全");
const recent = { healthy: [{ ts: 1, success_rate: 50 }] };
equal(modelStatusResults({ data: { recent_success_series: recent } }, [{ id: "healthy" }]).results[0].series.length, 1, "顶层逐小时映射兼容");
const many = Array.from({ length: 30 }, (_, ts) => ({ ts, success_rate: 100 }));
equal(modelStatusResults({ data: { models: [{ model_name: "healthy", recent_success_series: many }] } }, [{ id: "healthy" }]).results[0].series.length,
  24, "只显示最近 24 小时");

const fake = new FakeGateway();
const gateway = new NewApiGateway({ apiBase: () => "https://relay.example", timeoutMs: () => 5000, fetchImpl: fake.fetch });
const signedIn = await gateway.login("user", "secret");
const data = await gateway.performanceMetrics(signedIn);
ok(data.success === true && data.data.models.length === 7, "真实网关转发性能统计接口");
equal(fake.lastCall("/api/perf-metrics/summary").headers.authorization, `Bearer ${signedIn.accessToken}`, "带当前登录令牌读取");
equal(fake.callCount("/v1/chat/completions"), 0, "状态读取从不发推理请求");
const unavailable = new FakeGateway({ performanceMetricsDisabled: true });
const missingGateway = new NewApiGateway({ apiBase: () => "https://relay.example", timeoutMs: () => 5000, fetchImpl: unavailable.fetch });
const missingLogin = await missingGateway.login("user", "secret");
await assert.rejects(() => missingGateway.performanceMetrics(missingLogin), /not found/);
passed += 1;

console.log(`全部 ${passed} 项通过`);

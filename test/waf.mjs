/**
 * The Alibaba ESA/WAF challenge in front of some New API sites.
 *
 * Those sites used to answer every API call with a small HTML page instead of JSON. These checks
 * pin down the deterministic acw_sc__v2 calculation, the one-time retry with only edge cookies,
 * and the bound on retries when the challenge keeps changing.
 * @module dsh-api/test/waf
 */
import { attempt, equal, group, ok, report } from "./assert.mjs";
import { GatewayError, requestJson, solveAcwChallenge } from "../lib/util.js";

const CHALLENGE_ARG = "00112233445566778899aabbccddeeff00112233";
const CHALLENGE_PERMUTATION = "[5,39,12,1,40,18,27,33,6,2,23,14,36,8,31,19,10,25,3,37,16,29,7,34,21,11,38,4,26,17,35,9,30,13,24,20,32,15,22,28]";
// The same 40-character hex value the page's inline script would produce as acw_sc__v2.
const CHALLENGE_VALUE = "13502fb0203373ff4a077f639522a114c139f4d8";

function challengePage() {
  return `<html><body><script>var arg1='${CHALLENGE_ARG}';var m=${CHALLENGE_PERMUTATION};`
    + "document.cookie='acw_sc__v2='+value;</script></body></html>";
}

group("WAF challenge 计算");
equal("合成挑战算出已知 cookie", solveAcwChallenge(challengePage()), CHALLENGE_VALUE);
equal("普通 HTML 不算挑战", solveAcwChallenge("<html><body>not a challenge</body></html>"), undefined);
equal(
  "非法排列不计算",
  solveAcwChallenge("<script>var arg1='aabb';var m=[1,9,2];</script>"),
  undefined,
);

group("WAF 首轮挑战后只重试一次");
const flowOrigin = `https://waf-flow-${process.pid}-${Date.now()}.example.invalid`;
const flowUrl = `${flowOrigin}/api/user/login`;
const firstCalls = [];
let firstStep = 0;
const firstFetch = async (url, init) => {
  firstStep += 1;
  firstCalls.push({ url, init, headers: new Headers(init.headers) });
  if (firstStep === 1) {
    return new Response(challengePage(), {
      status: 200,
      headers: [
        ["content-type", "text/html; charset=utf-8"],
        ["set-cookie", "acw_tc=first; Path=/; Max-Age=3600"],
        ["set-cookie", "cdn_sec_tc=second; Path=/; Max-Age=3600"],
        ["set-cookie", "new_api_refresh=must-not-be-kept; Path=/"],
      ],
    });
  }
  return new Response(JSON.stringify({ success: true, data: { token: "ok" } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const loggedIn = await requestJson(flowUrl, {
  method: "POST",
  headers: { Authorization: "Bearer test-token" },
  body: { username: "tester" },
  timeoutMs: 5000,
  fetchImpl: firstFetch,
});
equal("挑战后拿到 JSON", loggedIn.payload, { success: true, data: { token: "ok" } });
equal("恰好请求两次", firstCalls.length, 2);
const retryHeaders = firstCalls[1].headers;
const retryCookie = retryHeaders.get("cookie") ?? "";
ok("重试携带算出的 acw_sc__v2", retryCookie.includes(`acw_sc__v2=${CHALLENGE_VALUE}`));
ok("重试携带首轮边缘 cookie", retryCookie.includes("acw_tc=first") && retryCookie.includes("cdn_sec_tc=second"));
ok("不保存站点的登录 cookie", !retryCookie.includes("new_api_refresh"));
equal("重试保留 Authorization", retryHeaders.get("authorization"), "Bearer test-token");
equal("重试保留 JSON 请求体", firstCalls[1].init.body, JSON.stringify({ username: "tester" }));
equal("请求头仍是 JSON", retryHeaders.get("content-type"), "application/json");
equal("重试保留禁止跟随重定向的设置", firstCalls[1].init.redirect, "error");

group("后续请求及 cookie 轮换");
const reuseCalls = [];
let reuseStep = 0;
const reuseFetch = async (url, init) => {
  reuseStep += 1;
  reuseCalls.push({ url, headers: new Headers(init.headers) });
  return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
    status: 200,
    headers: [
      ["content-type", "application/json"],
      ["set-cookie", `acw_tc=rotated-${reuseStep}; Path=/; Max-Age=3600`],
    ],
  });
};
await requestJson(`${flowOrigin}/api/user/self`, { fetchImpl: reuseFetch });
const reusedCookie = reuseCalls[0].headers.get("cookie") ?? "";
ok("同一站点的下一次请求直接带 WAF cookie", reusedCookie.includes(`acw_sc__v2=${CHALLENGE_VALUE}`));
await requestJson(`${flowOrigin}/api/user/self`, { fetchImpl: reuseFetch });
const rotatedCookie = reuseCalls[1].headers.get("cookie") ?? "";
ok("站点更新的 acw_tc 会在下次请求生效", rotatedCookie.includes("acw_tc=rotated-1"));
ok("没有把旧 acw_tc 再发出去", !rotatedCookie.includes("acw_tc=first"));

group("WAF 重复挑战有上限");
const repeatOrigin = `https://waf-repeat-${process.pid}-${Date.now()}.example.invalid`;
let repeatCalls = 0;
const repeatFetch = async () => {
  repeatCalls += 1;
  return new Response(challengePage(), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": `acw_tc=repeat-${repeatCalls}; Path=/; Max-Age=3600`,
    },
  });
};
const repeated = await attempt(() => requestJson(`${repeatOrigin}/api/user/self`, { fetchImpl: repeatFetch }));
ok("重复挑战以错误结束", repeated.ok === false);
ok(
  "报告非 JSON 而不是无限重试",
  repeated.error instanceof GatewayError && repeated.error.code === "invalid_json",
);
equal("最多两次 fetch", repeatCalls, 2);

report();

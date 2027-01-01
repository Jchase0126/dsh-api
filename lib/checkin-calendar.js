import { GatewayError } from "./util.js";

function amount(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Return only display fields, never raw gateway records or session data. */
export async function readCheckinCalendar({ gateway, session, month }) {
  if (typeof month !== "string" || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new GatewayError("月份格式应为 YYYY-MM", { status: 400, code: "invalid_month" });
  }
  if (typeof gateway?.checkinStatus !== "function") {
    throw new GatewayError("当前站点不支持签到查询", { status: 501, code: "checkin_unsupported" });
  }
  const status = await session.control(
    (stored, signal) => gateway.checkinStatus(stored, signal, month),
    AbortSignal.timeout(12_000),
  );
  const stats = status?.stats;
  const days = new Map();
  let complete = Array.isArray(stats?.records);
  for (const row of complete ? stats.records : []) {
    const date = row?.checkin_date;
    if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      complete = false;
      continue;
    }
    if (!date.startsWith(month + "-")) continue;
    const quota = amount(row.quota_awarded ?? row.quota);
    if (days.has(date) && days.get(date) !== quota) days.set(date, null);
    else days.set(date, quota);
  }
  const records = Array.from(days, ([date, quota]) => ({ date, quota }));
  const sum = complete && records.every(row => row.quota !== null)
    ? amount(records.reduce((total, row) => total + row.quota, 0)) : null;
  return {
    month, records,
    enabled: typeof status?.enabled === "boolean" ? status.enabled : null,
    checkedToday: typeof stats?.checked_in_today === "boolean" ? stats.checked_in_today : null,
    minQuota: amount(status?.min_quota), maxQuota: amount(status?.max_quota),
    totalCheckins: amount(stats?.total_checkins), totalQuota: amount(stats?.total_quota),
    monthQuota: amount(stats?.month_quota) ?? sum,
  };
}

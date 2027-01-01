import test from "node:test";
import assert from "node:assert/strict";
import { readCheckinCalendar } from "../lib/checkin-calendar.js";

function read(stats) {
  const session = { control: (fn, signal) => fn("stored", signal) };
  const gateway = { checkinStatus(stored, signal, month) {
    assert.equal(stored, "stored");
    assert.ok(signal instanceof AbortSignal);
    assert.equal(month, "2024-02");
    return { enabled: true, min_quota: 0, max_quota: 20, stats };
  } };
  return readCheckinCalendar({ gateway, session, month: "2024-02" });
}

test("calendar isolates month, deduplicates leap day and excludes private fields", async () => {
  const row = { checkin_date: "2024-02-29", quota_awarded: "12", token: "private" };
  assert.deepEqual(await read({ records: [row, row, { ...row, checkin_date: "2024-03-01" }],
    total_checkins: 9, total_quota: 100, checked_in_today: false }), {
    enabled: true, month: "2024-02", checkedToday: false, minQuota: 0, maxQuota: 20,
    totalCheckins: 9, totalQuota: 100, monthQuota: 12, records: [{ date: "2024-02-29", quota: 12 }],
  });
});

test("incomplete records are not presented as zero earnings", async () => {
  for (const records of [undefined, [{ checkin_date: "2024-02-30" }], [{ checkin_date: "2024-02-12", quota: false }]]) {
    const result = await read({ records });
    assert.equal(result.monthQuota, null);
    assert.equal(result.checkedToday, null);
    assert.equal(result.totalCheckins, null);
  }
  assert.equal((await read({ records: [] })).monthQuota, 0);
});

test("invalid months fail before querying the gateway", async () => {
  for (const month of [null, "2024-13", "2024-00", "2024-1", "2024-02&x=1"]) {
    await assert.rejects(readCheckinCalendar({ month }), { name: "GatewayError", status: 400 });
  }
});

// bun src/server/luminary/calendar.check.ts
// Three UTC calls a day, every day (weekends included), only after `from`, with unique keys.
import assert from "node:assert/strict";
import { planAuctions } from "./calendar";

const iso = (d: Date) => d.toISOString().slice(0, 16);

// a week from Saturday 00:00: 7 days of 3 calls, the weekend included, less the call at `from` itself
{
  const plan = planAuctions(["UBTC"], new Date("2026-11-28T00:00:00Z"), 6);
  assert.equal(plan.length, 20);
  assert.equal(plan[0]!.kind, "OPEN");
  assert.deepEqual([...new Set(plan.map((p) => p.tradingDay))].slice(0, 2), ["2026-11-28", "2026-11-29"]);
  assert.deepEqual(
    plan.filter((p) => p.tradingDay === "2026-11-29").map((p) => `${p.kind}@${iso(p.callTime)}`),
    ["MIDNIGHT@2026-11-29T00:00", "OPEN@2026-11-29T08:00", "CLOSE@2026-11-29T16:00"],
  );
}

// only calls after `from`; keys are unique
{
  const from = new Date("2026-10-13T09:00:00Z"); // after the 08:00 call
  assert.deepEqual(planAuctions(["UBTC"], from, 0).map((p) => p.kind), ["CLOSE"]);
  const many = planAuctions(["UBTC", "UETH", "WHYPE", "USOL"], from, 30);
  assert.equal(new Set(many.map((p) => p.key)).size, many.length);
  assert.ok(many.every((p, i) => i === 0 || p.callTime >= many[i - 1]!.callTime));
}

console.log("calendar: ok");

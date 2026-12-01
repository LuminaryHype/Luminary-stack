// After a deploy: fails unless the live app serves the expected commit (public mirror or source SHA, a prefix is enough)
// and its scheduled jobs report no error.
// Usage: node scripts/check-health.mjs <sha> [base URL, default https://useluminaries.com]
const [sha, base = "https://useluminaries.com"] = process.argv.slice(2);
if (!sha) throw new Error("usage: node scripts/check-health.mjs <sha> [base URL]");
const res = await fetch(`${base}/api/status`);
const { ok, data } = await res.json();
if (!ok) throw new Error(`/api/status answered ${res.status}`);
const { commit, publicCommit, contractsTag } = data.build;
console.log(`live: source ${commit}, public ${publicCommit ?? "not published yet"}, contracts ${contractsTag}`);
if (![commit, publicCommit].some((c) => c?.startsWith(sha.toLowerCase()))) {
  console.error(`expected ${sha}`);
  process.exit(1);
}
// every cron step reports { status }; anything but ok/idle is a failure worth stopping on
const failing = Object.entries(data.cron ?? {}).flatMap(([job, steps]) =>
  Object.entries(steps ?? {}).filter(([, s]) => s && s.status && !["ok", "idle"].includes(s.status)).map(([step, s]) => `${job}.${step}: ${s.status}`),
);
if (failing.length) {
  console.error(`failing jobs: ${failing.join(", ")}`);
  process.exit(1);
}
console.log("healthy");

import { createFileRoute } from "@tanstack/react-router";
import { checkPqKey, pqFingerprint } from "@/shielded/v2/pq";
import { rpc } from "@/server/luminary/db";
import { UserError, fail, handle, limit, ok, readJson } from "@/server/luminary/http";

// The directory of V2 accounts' ML-KEM-768 keys, by fingerprint (a post-quantum address carries only the fingerprint).
// Public keys only; the app checks each against its fingerprint, so this can withhold a key, never swap one.
//   GET ?h=0x…  the key with that fingerprint, or null
//   POST {pub}  publishes a key (any well-formed one; it is stored under its own fingerprint)
export const Route = createFileRoute("/api/v2/pqkey")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () => {
          const h = new URL(request.url).searchParams.get("h") ?? "";
          if (!/^0x[0-9a-f]{64}$/.test(h)) throw new UserError("h: a 32-byte fingerprint, 0x and lowercase hex");
          const pub = checkPqKey(await rpc<string | null>("lum_v2_pq_key", { p_hash: h }), h);
          const res = ok({ pub });
          if (pub) res.headers.set("Cache-Control", "public, max-age=86400, immutable"); // a fingerprint's key never changes
          return res;
        }),
      POST: ({ request }) =>
        handle(async () => {
          const limited = limit(request, "v2-pqkey", 10);
          if (limited) return limited;
          const pub = checkPqKey((await readJson(request)).pub);
          if (!pub) return fail("pub: an ML-KEM-768 public key (1,184 bytes, 0x hex)");
          await rpc("lum_v2_put_pq_key", { p_hash: pqFingerprint(pub), p_pub: pub });
          return ok({ hash: pqFingerprint(pub) });
        }),
    },
  },
});

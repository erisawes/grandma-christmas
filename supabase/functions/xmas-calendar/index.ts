// Calendar printing via Gelato. Host-only: every call needs the host key (XMAS_HOST_KEY secret).
// Secrets: GELATO_API_KEY (from the Gelato dashboard), XMAS_HOST_KEY (a word only Wes knows).
// Orders are created as drafts: Gelato charges nothing until the draft is approved in the Gelato dashboard.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// secret names are matched case-insensitively (Gelato_API_Key works as well as GELATO_API_KEY)
function env(name: string): string { const want = name.toLowerCase(); for (const [k, v] of Object.entries(Deno.env.toObject())) if (k.toLowerCase() === want) return v ?? ""; return ""; }
const GELATO_KEY = env("GELATO_API_KEY").trim();
const HOST_KEY = env("XMAS_HOST_KEY").trim();
const ORDER_API = "https://order.gelatoapis.com";
const PRODUCT_API = "https://product.gelatoapis.com";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const bad = (message: string, status = 400) => json({ error: message }, status);

async function gelato(method: string, url: string, body?: unknown) {
  const r = await fetch(url, {
    method,
    headers: { "X-API-KEY": GELATO_KEY, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`Gelato ${r.status}: ${data?.message || data?.error || text.slice(0, 300)}`);
  return data;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return bad("POST only", 405);
  let body: any;
  try { body = await req.json(); } catch { return bad("Bad JSON"); }
  const action = String(body.action ?? "");

  if (!HOST_KEY) return bad("XMAS_HOST_KEY secret is not set in Supabase yet.", 503);
  if (String(body.hostKey ?? "").trim().toLowerCase() !== HOST_KEY.trim().toLowerCase()) return bad("Host key is wrong.", 403);
  if (action !== "status" && !GELATO_KEY) return bad("GELATO_API_KEY secret is not set in Supabase yet.", 503);

  try {
    if (action === "status") {
      // names only (never values), so a mis-typed secret name can be spotted
      const names = Object.keys(Deno.env.toObject()).filter((k) => /gelato|xmas/i.test(k)).sort();
      return json({ ok: true, gelatoKey: !!GELATO_KEY, secretNames: names });
    }

    // Wall-calendar products Gelato can make for a country, so the host can pick size/orientation.
    if (action === "products") {
      const country = String(body.country ?? "US");
      const catalogs = await gelato("GET", `${PRODUCT_API}/v3/catalogs`);
      const list: any[] = Array.isArray(catalogs) ? catalogs : (catalogs.data ?? catalogs.catalogs ?? []);
      const cal = list.filter((c: any) => /calendar/i.test(String(c.catalogUid ?? c.uid ?? "") + " " + String(c.title ?? "")));
      const out: any[] = [];
      for (const c of cal) {
        const uid = c.catalogUid ?? c.uid;
        const res = await gelato("POST", `${PRODUCT_API}/v3/catalogs/${uid}/products:search`, { limit: 100, offset: 0 });
        for (const p of (res.products ?? [])) {
          out.push({ catalog: uid, productUid: p.productUid, attributes: p.attributes, dimensions: p.dimensions ?? null, country });
        }
      }
      return json({ catalogs: cal.map((c: any) => c.catalogUid ?? c.uid), products: out });
    }

    if (action === "product") {
      const p = await gelato("GET", `${PRODUCT_API}/v3/products/${encodeURIComponent(String(body.productUid))}`);
      return json(p);
    }

    const makeOrder = (orderType: "draft" | "order") => ({
      orderType,
      orderReferenceId: String(body.reference ?? ("strickland-calendar-" + Date.now())),
      customerReferenceId: "strickland-family",
      currency: "USD",
      items: [{
        itemReferenceId: "calendar-2027",
        productUid: String(body.productUid),
        quantity: Math.max(1, Math.min(50, Number(body.quantity ?? 1))),
        files: [{ type: "default", url: String(body.fileUrl) }],
      }],
      shippingAddress: body.shippingAddress,
      ...(body.shipmentMethodUid ? { shipmentMethodUid: String(body.shipmentMethodUid) } : {}),
    });

    if (action === "quote") {
      if (!body.productUid || !body.shippingAddress) return bad("productUid and shippingAddress are required.");
      const q = await gelato("POST", `${ORDER_API}/v4/orders:quote`, {
        orderReferenceId: "quote-" + Date.now(),
        customerReferenceId: "strickland-family",
        currency: "USD",
        products: [{ itemReferenceId: "calendar-2027", productUid: String(body.productUid), quantity: Math.max(1, Number(body.quantity ?? 1)), ...(body.fileUrl ? { files: [{ type: "default", url: String(body.fileUrl) }] } : {}) }],
        recipient: body.shippingAddress,
      });
      return json(q);
    }

    if (action === "order") {
      if (!body.productUid || !body.fileUrl || !body.shippingAddress) return bad("productUid, fileUrl and shippingAddress are required.");
      // Always a draft from here; the host approves and pays in the Gelato dashboard.
      const o = await gelato("POST", `${ORDER_API}/v4/orders`, makeOrder("draft"));
      return json({ id: o.id, status: o.fulfillmentStatus ?? o.status ?? "draft", order: o });
    }

    if (action === "order-status") {
      const o = await gelato("GET", `${ORDER_API}/v4/orders/${encodeURIComponent(String(body.orderId))}`);
      return json(o);
    }

    return bad("Unknown action");
  } catch (e) {
    console.error(action, e);
    return bad((e as Error)?.message ?? "Something went wrong", 502);
  }
});

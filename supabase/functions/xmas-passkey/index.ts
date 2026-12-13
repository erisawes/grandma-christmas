// Passkey sign-in for the Grandma Christmas site.
// Family word is the enrollment code; after that each phone signs in with Face ID / Touch ID / PIN.
// Runs with the service role; the page never reads the passkey tables directly.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "npm:@simplewebauthn/server@13";
import { isoBase64URL } from "npm:@simplewebauthn/server@13/helpers";

const RP_NAME = "Grandma Christmas Extravaganza";
const RP_ID = Deno.env.get("XMAS_RP_ID") ?? "erisawes.github.io";
const ORIGINS = (Deno.env.get("XMAS_ORIGINS") ?? "https://erisawes.github.io").split(",").map((s) => s.trim());
const SESSION_DAYS = 365;

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const bad = (message: string, status = 400) => json({ error: message }, status);

function randomId(bytes = 24): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return isoBase64URL.fromBuffer(a);
}

async function familyWordOk(word: string): Promise<boolean> {
  const { data } = await sb.from("xmas_settings").select("value").eq("key", "family_key").maybeSingle();
  return !!data && !!word && data.value.trim().toLowerCase() === word.trim().toLowerCase();
}

async function saveChallenge(kind: "register" | "login", challenge: string, guestName?: string): Promise<string> {
  const id = randomId(16);
  const now = new Date().toISOString();
  const expires_at = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await sb.from("xmas_challenges").delete().lt("expires_at", now); // sweep abandoned attempts
  await sb.from("xmas_sessions").delete().lt("expires_at", now);
  const { error } = await sb.from("xmas_challenges").insert({ id, challenge, kind, guest_name: guestName ?? null, expires_at });
  if (error) throw error;
  return id;
}

async function takeChallenge(id: string, kind: "register" | "login") {
  const { data } = await sb.from("xmas_challenges").select("*").eq("id", id).eq("kind", kind).maybeSingle();
  if (data) await sb.from("xmas_challenges").delete().eq("id", id);
  if (!data || new Date(data.expires_at).getTime() < Date.now()) return null;
  return data;
}

async function newSession(guestName: string, credentialId: string) {
  const token = randomId(32);
  const expires_at = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
  const { error } = await sb.from("xmas_sessions").insert({ token, guest_name: guestName, credential_id: credentialId, expires_at });
  if (error) throw error;
  return { token, name: guestName, expires_at };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return bad("POST only", 405);
  let body: any;
  try { body = await req.json(); } catch { return bad("Bad JSON"); }
  const action = String(body.action ?? "");

  try {
    if (action === "register-options") {
      const name = String(body.name ?? "").trim().slice(0, 80);
      if (!name) return bad("Tell us your name first.");
      if (!(await familyWordOk(String(body.familyKey ?? "")))) return bad("That's not the family word.", 403);
      const userID = new Uint8Array(16);
      crypto.getRandomValues(userID);
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: RP_ID,
        userName: name,
        userDisplayName: name,
        userID,
        attestationType: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      });
      const challengeId = await saveChallenge("register", options.challenge, name);
      return json({ challengeId, options });
    }

    if (action === "register-verify") {
      const ch = await takeChallenge(String(body.challengeId ?? ""), "register");
      if (!ch) return bad("That took too long. Try again.", 410);
      const verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: ch.challenge,
        expectedOrigin: ORIGINS,
        expectedRPID: RP_ID,
        requireUserVerification: false,
      });
      if (!verification.verified || !verification.registrationInfo) return bad("Could not verify the passkey.", 403);
      const cred = verification.registrationInfo.credential;
      const row = {
        credential_id: cred.id,
        public_key: isoBase64URL.fromBuffer(cred.publicKey),
        counter: cred.counter,
        transports: cred.transports ?? [],
        guest_name: ch.guest_name,
        last_used_at: new Date().toISOString(),
      };
      const { error } = await sb.from("xmas_passkeys").upsert(row);
      if (error) throw error;
      return json(await newSession(ch.guest_name, cred.id));
    }

    if (action === "login-options") {
      const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: "preferred", allowCredentials: [] });
      const challengeId = await saveChallenge("login", options.challenge);
      return json({ challengeId, options });
    }

    if (action === "login-verify") {
      const ch = await takeChallenge(String(body.challengeId ?? ""), "login");
      if (!ch) return bad("That took too long. Try again.", 410);
      const credId = String(body.response?.id ?? "");
      const { data: pk } = await sb.from("xmas_passkeys").select("*").eq("credential_id", credId).maybeSingle();
      if (!pk) return bad("This phone's passkey isn't on the list. Use the family word once to set it up.", 404);
      const verification = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: ch.challenge,
        expectedOrigin: ORIGINS,
        expectedRPID: RP_ID,
        requireUserVerification: false,
        credential: {
          id: pk.credential_id,
          publicKey: isoBase64URL.toBuffer(pk.public_key),
          counter: Number(pk.counter),
          transports: pk.transports,
        },
      });
      if (!verification.verified) return bad("Could not verify the passkey.", 403);
      await sb.from("xmas_passkeys").update({ counter: verification.authenticationInfo.newCounter, last_used_at: new Date().toISOString() }).eq("credential_id", pk.credential_id);
      return json(await newSession(pk.guest_name, pk.credential_id));
    }

    if (action === "session") {
      const token = String(body.token ?? "");
      const { data } = await sb.from("xmas_sessions").select("guest_name, expires_at").eq("token", token).maybeSingle();
      if (!data || new Date(data.expires_at).getTime() < Date.now()) return json({ ok: false });
      return json({ ok: true, name: data.guest_name });
    }

    return bad("Unknown action");
  } catch (e) {
    console.error(action, e);
    return bad((e as Error)?.message ?? "Something went wrong", 500);
  }
});

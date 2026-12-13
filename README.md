# Grandma Christmas Extravaganza
Family party page: RSVP and potluck, 2027 family calendar photos, important dates, notes for Grandma.
Static page on GitHub Pages; data in Supabase. No accounts of any kind for the family. No personal data lives in this repo.

## Sign-in
- First visit on a phone: name + the family word. If the phone supports passkeys, one is saved right then (Face ID / fingerprint / PIN).
- Every visit after: "Sign in with your passkey". Phones that can't do passkeys keep using the family word.
- Server side: `supabase/functions/xmas-passkey` (SimpleWebAuthn, service role). It stores credentials in `xmas_passkeys`, one-time challenges in `xmas_challenges`, and 1-year sessions in `xmas_sessions`.
- Row Level Security on every `xmas_*` table calls `xmas_key_ok()`, which passes on a valid `x-session` header or the family word in `x-family-key`.
- Relying party: `erisawes.github.io`. Override with the `XMAS_RP_ID` / `XMAS_ORIGINS` secrets if the site moves.

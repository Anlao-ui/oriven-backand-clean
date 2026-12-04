# Supabase Auth emails from support@joincamo.com (Zoho SMTP)

Supabase Auth keeps doing everything security-related — the recovery token,
its expiry, single use, rate limits and the password update. Only the
delivery changes: Supabase hands its emails to an SMTP server, and the
reset email uses CAMO's template.

None of this is code; it is configured in two dashboards. Nothing here is
set automatically.

## 1. Zoho — the mailbox and an app password

The `joincamo.com` mailbox is hosted at Zoho (EU data centre). Public DNS
(checked 2026-12-04): MX `mx.zoho.eu` / `mx2.zoho.eu` / `mx3.zoho.eu`, SPF
`v=spf1 include:zohomail.eu include:_spf-eu.ionos.com ~all`, DKIM selector
`zmail._domainkey`. There is no DMARC record yet and no Resend record for
`joincamo.com`.

1. Zoho Mail → **My Account** → **Security** → **App Passwords** → generate a
   password named `supabase-auth-smtp` for `support@joincamo.com`. It is the
   SMTP password below. Never paste it in chat or commit it.

(Alternative: send through Resend instead. Then `joincamo.com` must first be
added and **Verified** in resend.com → Domains, which needs the DNS records
Resend shows to be added at the DNS host; host `smtp.resend.com`, port 465,
username `resend`, password a Resend API key with sending access.)

## 2. Supabase — custom SMTP

Supabase dashboard → project → **Authentication** → **Emails** → **SMTP Settings**
(older dashboards: Project Settings → Authentication → SMTP) → **Enable custom SMTP**:

| Field | Value |
|---|---|
| Sender email | `support@joincamo.com` |
| Sender name | `CAMO` |
| Host | `smtp.resend.com` |
| Port | `465` |
| Username | `resend` |
| Password | the key from step 1.2 |
| Minimum interval between emails | keep the default |

Save. Supabase now sends **all** its auth emails through Zoho (password
reset, email change, invite, magic link — CAMO's own verification email is
sent by the backend, not by Supabase, and is unaffected).

**Authentication → Rate Limits**: with custom SMTP, "Rate limit for sending
emails" becomes editable (Supabase's default is low). Keep it modest, e.g.
30–60 per hour; the per-address limit on recovery requests stays in place.

## 3. Supabase — the reset email template

**Authentication** → **Emails** → **Templates** → **Reset password**:

- Subject: `Reset your CAMO password`
- Body (HTML): the full contents of `docs/email/supabase-reset-password.html`
  (generated from `services/email/templates.js` by
  `node scripts/supabase-email-templates.js`). It uses Supabase's own
  `{{ .ConfirmationURL }}` — leave it exactly as is.

## 4. Supabase — where the link may return to

**Authentication** → **URL Configuration**:

- Site URL: `https://joincamo.com`
- Redirect URLs must include `https://joincamo.com/app` (the app sends
  `redirectTo: <origin>/app`; a link to an unlisted URL falls back to the Site
  URL, which the app also handles).

## 5. Verify (one real reset, on your own account)

1. joincamo.com/login → your email → **Forgot password?** The page says
   "If a CAMO account exists for this email, a reset link is on its way."
2. The email arrives from **CAMO <support@joincamo.com>**, subject
   "Reset your CAMO password", with the CAMO layout.
   In Resend → **Emails** it appears as sent; in Supabase → Logs → Auth the
   recovery request shows no SMTP error.
3. Click **Reset Password** → the app shows "set a new password" → save.
4. Sign out, sign in with the new password (works) and the old one (fails).
5. Click the same email link again → the app says the link has expired or
   was already used.
6. Create a new account to confirm signup verification still arrives
   (backend email, unaffected by these settings).

If step 2 fails (no email), Supabase → Logs → Auth shows the SMTP error;
switching custom SMTP off restores Supabase's default sender immediately.

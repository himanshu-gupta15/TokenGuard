# Firebase production checklist

TokenGuard uses Firebase Authentication only:

- the web app signs users in with the Firebase Web SDK;
- the gateway verifies tokens and session cookies with the Admin SDK.

Development and tests use the Auth Emulator (`npm run emulators`). Everything below is for a real project.

## 1. Project and web app

1. In the [Firebase console](https://console.firebase.google.com), create a project, for example `tokenguard-prod`. Google Analytics is not needed. The project id is `FIREBASE_PROJECT_ID` (gateway) and `NEXT_PUBLIC_FIREBASE_PROJECT_ID` (web).
2. Go to **Project settings → General → Your apps** and add a **Web** app. Copy:
   - `apiKey` → `NEXT_PUBLIC_FIREBASE_API_KEY`;
   - `authDomain` → `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`.

   These values are public by design. Security comes from authorized domains and the rules below, not from hiding them.
3. Go to **Project settings → Service accounts** and choose **Generate new private key**.
   - The JSON file is `FIREBASE_SERVICE_ACCOUNT_JSON` on the gateway. Put it on one line, for example with `jq -c . key.json`.
   - **This is a secret.** Store it only in the gateway host's environment, and delete the downloaded file afterwards.
   - The gateway refuses to start in production without it, and refuses `FIREBASE_AUTH_EMULATOR_HOST` in production.

## 2. Sign-in providers

Under **Authentication → Sign-in method**:

- **Email/Password**: enable it. Leave "Email link (passwordless)" off: the app does not use it.
- **Google**: enable it, and set the public-facing name and support email.
- **GitHub**:
  1. On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App** (create it under your organization if the product belongs to one).
     - Homepage URL: `https://app.example.com`
     - Authorization callback URL: the one Firebase shows when you enable GitHub, `https://<project>.firebaseapp.com/__/auth/handler`. If you use a custom auth domain, use that domain instead.
  2. Copy the GitHub **Client ID** and a new **Client secret** into Firebase's GitHub provider settings. The secret stays in Firebase; TokenGuard never sees it.
- **One account per email address** (Authentication → Settings → User account linking): keep the default, "Link accounts that use the same email". TokenGuard assumes one user per verified email. The README's Known limitations describe what happens when an unverified password account meets a Google sign-in for the same email.

## 3. Authorized domains

Go to **Authentication → Settings → Authorized domains**:

- add `app.example.com` (and any other domain the web app is served from);
- remove `localhost` from the production project. Use the emulator, or a separate Firebase project, for development.

Firebase checks these domains for:

- the sign-in popups (Google, GitHub);
- the `continueUrl` in verification and password-reset emails, which point back to `/verify-email?done=1` and `/signin` on the web app.

A domain that is missing here makes those flows fail with `auth/unauthorized-domain` or `auth/unauthorized-continue-uri`.

## 4. Email templates

Go to **Authentication → Templates**:

- **Email address verification** and **Password reset**:
  - set the sender name (for example "TokenGuard");
  - check the subject and body text. Firebase fills in the action link;
  - after the action, the user is sent back to the web app (see section 3).
- **Sender domain** (recommended): under **Templates → Customize domain**, send from your own domain, for example `noreply@example.com`. Firebase shows the DNS records to add. Without this, mail comes from `noreply@<project>.firebaseapp.com`, which spam filters treat less kindly.
- **Action URL**: keep Firebase's default handler. TokenGuard does not ship a custom action page.

Invitations to organizations are not emailed (see Known limitations). The inviter copies the link.

## 5. Password policy

Under **Authentication → Settings → Password policy**, if your project offers it:

- require at least 8 characters (the sign-up form already asks for 8), with mixed case and a number if you want stronger passwords;
- choose **Require** enforcement rather than **Notify**, so weak passwords are refused at sign-up.

Under **Authentication → Settings → User actions**:

- keep **Enable create (sign-up)** on, since the web app has public sign-up;
- keep **Enable delete** off. Account deletion goes through the gateway (`DELETE /api/app/me`), which removes the user's org memberships and data first.

Abuse protection: email enumeration protection is on by default for new projects; keep it on. The gateway rate-limits session creation per IP (`AUTH_RATE_LIMIT_PER_MINUTE`).

## 6. App Check (optional, not wired in)

[App Check](https://firebase.google.com/docs/app-check) makes Firebase accept only requests from your real web app, using reCAPTCHA Enterprise. It reduces scripted sign-up and password-guessing traffic against the Firebase Auth API.

TokenGuard does not initialize App Check today. To add it:

1. Register the web app under **App Check** with reCAPTCHA Enterprise (a Google Cloud project with the reCAPTCHA Enterprise API; there is a free monthly assessment quota).
2. In `web/src/lib/firebase.ts`, call `initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true })` before the first auth call. Do not initialize it when the emulator is used.
3. Extend the CSP in `web/src/lib/csp.ts`:
   - `script-src` and `frame-src`: `https://www.google.com` and `https://www.gstatic.com`;
   - `connect-src`: `https://content-firebaseappcheck.googleapis.com`.

   The e2e suite fails on any CSP violation, so a missing entry shows up in tests.
4. Watch the App Check metrics for a few days in **Monitor** mode, then turn on **Enforce** for Authentication.

## 7. Super admin

Super-admin access is a Firebase custom claim that only the command line can set. After you have signed up in the web app, run:

```bash
node dist/cli/superadmin.js you@example.com          # in the gateway container (Render Shell)
node dist/cli/superadmin.js you@example.com --revoke
```

The claim is read from Firebase on every `/api/super` request, so revoking it takes effect at once.

## 8. Check it

- Sign up with email and password, open the verification email, and land on `/verify-email?done=1`.
- Sign in with Google and with GitHub (popups open and close; there are no CSP errors in the browser console).
- Reset a password from `/forgot-password`.
- Sign out and confirm that `/app` sends you to `/signin`.

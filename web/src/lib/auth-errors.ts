/** Friendly messages for Firebase Authentication and gateway session errors. */
import { isApiError } from "./api";

const FIREBASE: Record<string, string> = {
  "auth/invalid-credential": "That email and password don't match.",
  "auth/wrong-password": "That email and password don't match.",
  "auth/user-not-found": "That email and password don't match.",
  "auth/invalid-login-credentials": "That email and password don't match.",
  "auth/email-already-in-use": "An account with this email already exists. Sign in instead.",
  "auth/weak-password": "Choose a stronger password (at least 8 characters).",
  "auth/password-does-not-meet-requirements": "Choose a stronger password: at least 8 characters with a mix of letters and numbers.",
  "auth/invalid-email": "Enter a valid email address.",
  "auth/too-many-requests": "Too many attempts. Wait a few minutes and try again.",
  "auth/user-disabled": "This account has been disabled.",
  "auth/popup-closed-by-user": "The sign-in window was closed before finishing.",
  "auth/cancelled-popup-request": "The sign-in window was closed before finishing.",
  "auth/popup-blocked": "Your browser blocked the sign-in window. Allow pop-ups for this site and try again.",
  "auth/account-exists-with-different-credential": "You already have an account with this email using another sign-in method. Sign in with that method first.",
  "auth/network-request-failed": "Network error. Check your connection and try again.",
  "auth/operation-not-allowed": "This sign-in method is not enabled.",
  "auth/unauthorized-domain": "Sign-in is not enabled for this domain.",
  "auth/requires-recent-login": "Please sign in again to continue.",
};

const GATEWAY: Record<string, string> = {
  email_in_use: "Another account already uses this email. Sign in with the method you used before.",
  recent_sign_in_required: "Please sign in again.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  account_disabled: "This account has been disabled.",
  identity_unavailable: "Sign-in is temporarily unavailable. Please retry.",
  sso_not_configured: "Single sign-on is not set up for this email domain. Sign in another way, or ask your administrator.",
  sso_not_allowed: "This sign-in method is not allowed for your email address.",
  sso_not_enabled: "Single sign-on is not enabled.",
  gateway_unreachable: "The service is unavailable. Please retry.",
};

export function authErrorMessage(err: unknown): string {
  if (isApiError(err)) return GATEWAY[err.code] ?? err.message;
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : "";
  return FIREBASE[code] ?? "Something went wrong. Please try again.";
}

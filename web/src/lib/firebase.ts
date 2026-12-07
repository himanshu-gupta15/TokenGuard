"use client";
/**
 * Firebase Authentication in the browser. Firebase only signs the user in; the app then trades
 * the ID token for the gateway's httpOnly session cookie and signs out of Firebase locally
 * (in-memory persistence: no Firebase refresh token is kept in browser storage).
 */
import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  GithubAuthProvider,
  GoogleAuthProvider,
  inMemoryPersistence,
  OAuthProvider,
  SAMLAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type Auth,
  type User,
} from "firebase/auth";
import { api } from "./api";
import type { ApiUser, OrgSummary } from "./types";

const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "demo-api-key",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "demo-tokenguard.firebaseapp.com",
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "demo-tokenguard",
};
const emulatorHost = process.env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST;

let auth: Auth | null = null;
let ready: Promise<void> | null = null;

function firebaseAuth(): { auth: Auth; ready: Promise<void> } {
  if (!auth) {
    // "demo-" projects exist only in the emulator; never send their traffic to real Firebase.
    if (config.projectId.startsWith("demo-") && !emulatorHost) throw new Error("Firebase is not configured: set NEXT_PUBLIC_FIREBASE_* (or the Auth Emulator host for development).");
    const app: FirebaseApp = getApps().length ? getApp() : initializeApp(config);
    auth = getAuth(app);
    if (emulatorHost) connectAuthEmulator(auth, `http://${emulatorHost}`, { disableWarnings: true });
    ready = setPersistence(auth, inMemoryPersistence);
  }
  return { auth, ready: ready ?? Promise.resolve() };
}

export interface SessionResult {
  user: ApiUser;
  orgs: OrgSummary[];
}

/** Trades a fresh ID token for the gateway session cookie. */
async function startSession(user: User): Promise<SessionResult> {
  const idToken = await user.getIdToken(true);
  return api<SessionResult>("/api/auth/session", { method: "POST", body: { id_token: idToken } });
}

export type Provider = "google" | "github";

export async function signInWithProvider(provider: Provider): Promise<SessionResult> {
  const { auth, ready } = firebaseAuth();
  await ready;
  const p = provider === "google" ? new GoogleAuthProvider() : new GithubAuthProvider();
  if (provider === "github") p.addScope("user:email");
  const cred = await signInWithPopup(auth, p);
  try {
    return await startSession(cred.user);
  } finally {
    await signOut(auth);
  }
}

/**
 * SSO (Identity Platform OIDC/SAML): the gateway names the org's provider for the email's domain,
 * Firebase runs the redirect dance in a popup, and the gateway checks again that this provider
 * may sign in this email before it creates the session.
 */
export async function signInWithSso(email: string): Promise<SessionResult> {
  const sso = await api<{ provider_id: string; type: "oidc" | "saml"; display_name: string }>(`/api/auth/sso?email=${encodeURIComponent(email)}`);
  const { auth, ready } = firebaseAuth();
  await ready;
  const provider = sso.type === "saml" ? new SAMLAuthProvider(sso.provider_id) : new OAuthProvider(sso.provider_id);
  if (provider instanceof OAuthProvider) provider.setCustomParameters({ login_hint: email });
  const cred = await signInWithPopup(auth, provider);
  try {
    return await startSession(cred.user);
  } finally {
    await signOut(auth);
  }
}

export async function signInWithPassword(email: string, password: string): Promise<SessionResult> {
  const { auth, ready } = firebaseAuth();
  await ready;
  const cred = await signInWithEmailAndPassword(auth, email, password);
  try {
    return await startSession(cred.user);
  } finally {
    await signOut(auth);
  }
}

/** Creates the account, sends the verification email and starts a session. */
export async function signUpWithPassword(email: string, password: string, name: string): Promise<SessionResult> {
  const { auth, ready } = firebaseAuth();
  await ready;
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  try {
    if (name) await updateProfile(cred.user, { displayName: name });
    await sendEmailVerification(cred.user, { url: `${window.location.origin}/verify-email?done=1` });
    return await startSession(cred.user);
  } finally {
    await signOut(auth);
  }
}

/** Re-sends the verification email; needs the password because no Firebase session is kept. */
export async function resendVerification(email: string, password: string): Promise<void> {
  const { auth, ready } = firebaseAuth();
  await ready;
  const cred = await signInWithEmailAndPassword(auth, email, password);
  try {
    await sendEmailVerification(cred.user, { url: `${window.location.origin}/verify-email?done=1` });
  } finally {
    await signOut(auth);
  }
}

/** Re-sends the verification email for an account that signs in with Google or GitHub. */
export async function resendVerificationWithProvider(provider: Provider): Promise<void> {
  const { auth, ready } = firebaseAuth();
  await ready;
  const cred = await signInWithPopup(auth, provider === "google" ? new GoogleAuthProvider() : new GithubAuthProvider());
  try {
    if (!cred.user.emailVerified) await sendEmailVerification(cred.user, { url: `${window.location.origin}/verify-email?done=1` });
  } finally {
    await signOut(auth);
  }
}

export async function sendPasswordReset(email: string): Promise<void> {
  const { auth, ready } = firebaseAuth();
  await ready;
  await sendPasswordResetEmail(auth, email, { url: `${window.location.origin}/signin` });
}

export async function signOutEverywhere(): Promise<void> {
  await api("/api/auth/logout", { method: "POST" });
}

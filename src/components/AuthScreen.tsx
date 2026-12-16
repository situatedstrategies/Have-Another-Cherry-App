import React, { useEffect, useState } from 'react';
import {
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
  OAuthProvider,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  getAdditionalUserInfo,
  type User as FirebaseUser,
} from 'firebase/auth';
import { analytics } from '@heycatch/sdk';
import { Trans, useTranslation } from 'react-i18next';
import { t } from '../i18n';
import LanguageSelect from './LanguageSelect';
import { auth, applyKeepSignedIn, ensureAppCheck } from '../firebase';
import { preloadRecaptcha, verifyRecaptcha } from '../lib/recaptcha';
import { Mail, Lock, User, AlertCircle, CheckCircle2, Check, Circle } from 'lucide-react';
import LegalModal, { LegalDoc } from './LegalModal';
import {
  PASSWORD_REQUIREMENTS,
  checkPassword,
  isPasswordValid,
  passwordPolicyMessage,
  passwordRequirementLabel,
} from '../lib/password';
import CherryLogo from './CherryLogo';
import { trackAuthFollowUp } from '../lib/authFollowUp';

// Eligibility is 13+ (parent or guardian permission under 18) and signup records an age attestation.
const TERMS_VERSION = '2026-11-14';

// Firebase folds an unknown address and a wrong password into one error, so a
// failed sign-in asks the server whether the address has an account and which
// sign-in methods it has. Null means the check itself failed.
async function accountLookup(
  email: string
): Promise<{ exists: boolean; providers: string[] } | null> {
  try {
    const res = await fetch('/api/account-lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data.exists !== 'boolean') return null;
    return {
      exists: data.exists,
      providers: Array.isArray(data.providers)
        ? data.providers.filter((p: unknown) => typeof p === 'string')
        : [],
    };
  } catch {
    return null;
  }
}

const isCredentialMismatch = (code: unknown) =>
  code === 'auth/invalid-credential' ||
  code === 'auth/wrong-password' ||
  code === 'auth/user-not-found';

// Turn Firebase's internal auth error codes into friendly text.
function friendlyAuthError(err: any): string {
  switch (err?.code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return t('auth.err.credential');
    case 'auth/invalid-email':
      return t('auth.err.invalidEmail');
    case 'auth/email-already-in-use':
      return t('auth.err.emailInUse');
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return passwordPolicyMessage();
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return t('auth.err.cancelled');
    case 'auth/account-exists-with-different-credential':
      return t('auth.err.differentCredential');
    case 'auth/too-many-requests':
      return t('auth.err.tooMany');
    case 'auth/operation-not-allowed':
      return t('auth.err.notAllowed');
    case 'auth/network-request-failed':
      return t('auth.err.network');
    case 'auth/popup-blocked':
      return t('auth.err.popupBlocked');
    case 'auth/unauthorized-domain':
      return t('auth.err.unauthorizedDomain');
    case 'auth/ui-timeout':
      return t('auth.err.timeout');
    default:
      return t('errors.generic');
  }
}

// True while a reCAPTCHA image challenge is open on the page. App Check's
// reCAPTCHA Enterprise key can answer a low score with a puzzle, and every
// sign-in request waits for App Check, so it waits on the puzzle too. The
// challenge lives in a "bframe" iframe that reCAPTCHA keeps in the page,
// hidden, between challenges; it counts only while it is visible.
function recaptchaChallengeOpen(): boolean {
  try {
    return Array.from(document.querySelectorAll('iframe')).some((frame) => {
      if (!/recaptcha/.test(frame.src) || !/bframe/.test(frame.src)) return false;
      const box = frame.getBoundingClientRect();
      return (
        getComputedStyle(frame).visibility === 'visible' &&
        box.width > 0 &&
        box.height > 0 &&
        box.bottom > 0 &&
        box.top < window.innerHeight
      );
    });
  } catch {
    return false;
  }
}

// The longest a puzzle can hold the timeout open. reCAPTCHA expires a
// challenge after two minutes, so this only stops a page that was left open.
const CHALLENGE_GRACE_MS = 5 * 60_000;

// Rejects if the auth call neither resolves nor rejects within `ms`, so the UI
// can recover instead of sitting on "Please wait..." forever. If the underlying
// sign-in still completes later, onAuthStateChanged picks it up regardless.
// The clock pauses while a reCAPTCHA puzzle is open: before, someone still
// working through one was told the server could not be reached.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const giveUpAt = Date.now() + ms + CHALLENGE_GRACE_MS;
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      if (recaptchaChallengeOpen() && Date.now() < giveUpAt) {
        timer = setTimeout(expire, 5_000);
        return;
      }
      const err: any = new Error('Sign-in timed out');
      err.code = 'auth/ui-timeout';
      reject(err);
    };
    timer = setTimeout(expire, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

// The one business outcome autocapture cannot see: a brand-new account.
// Sign-up goes straight from the browser to Firebase Auth with no server
// route of ours in the path, so the client is the only side that knows.
// Identify first so the event attaches to the person, not an anonymous one.
function reportSignupCompleted(user: {
  uid: string;
  email: string | null;
  displayName: string | null;
}) {
  analytics.setIdentity(user.uid, {
    ...(user.email ? { email: user.email } : {}),
    ...(user.displayName ? { name: user.displayName } : {}),
  });
  analytics.trackEvent('signup_completed');
}

// Record proof-of-consent on the user's doc (merge so it doesn't disturb other fields).
async function recordTermsAcceptance(uid: string) {
  try {
    // The sign-in screen's only Firestore use, so the database (a third of
    // the signed-out page's code otherwise) is fetched here, on sign-up.
    const [{ doc, setDoc }, { db }] = await Promise.all([
      import('firebase/firestore'),
      import('../firestore'),
    ]);
    await setDoc(
      doc(db, 'users', uid),
      {
        termsAcceptedAt: new Date().toISOString(),
        termsVersion: TERMS_VERSION,
        // The 13+ attestation made at signup (under 18 requires a parent or
        // guardian's permission, per the Terms).
        ageAttestedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  } catch (e) {
    console.error('Failed to record terms acceptance', e);
  }
}

// Which view to open on. The marketing site sends people here from two very
// different buttons: "Create an account" and "Log in". Landing a would-be
// signup on the login form and making them find a small text link at the bottom
// is where that funnel leaked, so the intent travels in the URL.
//
// Accepts ?signup / ?signup=1 / #signup, and the login equivalents, so the site
// can link either way without this having to know which form it used.
function initialIsLogin(): boolean {
  if (typeof window === 'undefined') return true;
  const { search, hash } = window.location;
  const q = new URLSearchParams(search);
  const wantsSignup = q.has('signup') || q.get('mode') === 'signup' || hash === '#signup';
  const wantsLogin = q.has('login') || q.get('mode') === 'login' || hash === '#login';
  if (wantsSignup) return false;
  if (wantsLogin) return true;
  return true;
}

export default function AuthScreen() {
  const { t } = useTranslation();
  const [isLogin, setIsLogin] = useState(initialIsLogin);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  // Separate loading flags so a hung Google popup can never wedge the email
  // form (or vice versa); both buttons still disable during any attempt.
  const [emailLoading, setEmailLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [appleLoading, setAppleLoading] = useState(false);
  const loading = emailLoading || googleLoading || appleLoading;
  const [agreeTerms, setAgreeTerms] = useState(false);
  // Opt-in to staying signed in across visits. Off by default: without it the
  // session ends with the browser tab and the next visit asks for login again.
  const [keepSignedIn, setKeepSignedIn] = useState(false);
  const [legalDoc, setLegalDoc] = useState<LegalDoc | null>(null);
  const [isReset, setIsReset] = useState(false);
  const [info, setInfo] = useState('');

  // reCAPTCHA Enterprise is fetched when the email form is first touched
  // (focus or pointer, below), not when the page opens: its script is 350 KB
  // plus two frames, which was the heaviest thing on the signed-out screen
  // and arrived after everything else. Someone typing an email address has
  // it ready long before they submit; the Google and Apple buttons never
  // need it. Its badge is hidden (index.css) and Google's notice stands in,
  // so nothing visible depends on when it loads.
  const [recaptchaRequested, setRecaptchaRequested] = useState(false);
  const requestRecaptcha = () => {
    if (recaptchaRequested) return;
    setRecaptchaRequested(true);
    preloadRecaptcha();
  };

  // Complete a Google sign-in that came back via the redirect flow (mobile).
  // Success swaps this screen out through onAuthStateChanged; this hook only
  // needs to record consent for brand-new accounts and surface failures.
  useEffect(() => {
    // Tracked (see authFollowUp.ts) so the funnel sign-in page can wait for a
    // new account's consent record before it navigates away.
    trackAuthFollowUp(
      getRedirectResult(auth).then((result) => {
        if (result && getAdditionalUserInfo(result)?.isNewUser) {
          reportSignupCompleted(result.user);
          return recordTermsAcceptance(result.user.uid);
        }
      })
    ).catch((err) => {
      // This check runs on every load, usually with no redirect pending, so a
      // network hiccup here is not worth alarming the user over. Real sign-in
      // attempts report their own network failures.
      if (err?.code !== 'auth/network-request-failed') {
        setError(friendlyAuthError(err));
      }
    });
  }, []);

  // Switch between Log in / Sign up / Reset views, clearing any messages.
  const switchMode = (next: 'login' | 'signup' | 'reset') => {
    setError('');
    setInfo('');
    setIsReset(next === 'reset');
    if (next !== 'reset') setIsLogin(next === 'login');
  };

  // Password policy for new accounts, shared with the reset form in
  // AuthActionHandler so the two cannot drift apart.
  const passwordChecks = checkPassword(password);
  const passwordValid = isPasswordValid(password);

  // One popup/redirect dance shared by every federated provider (Google,
  // Apple), so their behavior can never drift apart.
  const handleProviderAuth = async (
    provider: GoogleAuthProvider | OAuthProvider,
    setBusy: (v: boolean) => void
  ) => {
    // New (sign-up) accounts must accept the terms first - matches the email flow.
    if (!isLogin && !agreeTerms) {
      setError(t('auth.confirmTerms'));
      return;
    }
    setError('');
    // Mobile browsers (and home-screen installs) handle popups poorly or not at
    // all; the full-page redirect flow is the reliable path there. The popup
    // stays for desktop, where redirect would lose in-page state unnecessarily.
    const preferRedirect = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    try {
      setBusy(true);
      // Store and apply the "keep me signed in" choice before anything
      // happens, especially before the redirect flow navigates away from the
      // app. Inside the try so a persistence failure (private browsing, a
      // browser that blocks storage) reports instead of wedging the button.
      await applyKeepSignedIn(keepSignedIn);
      if (preferRedirect) {
        // Navigates away from the app; the watchdog only matters if the
        // pre-redirect handshake stalls, so the button can't stick forever.
        await withTimeout(signInWithRedirect(auth, provider), 30_000);
        return;
      }
      // Long timeout: the user may legitimately spend time in the popup. If the
      // popup completes but can never message back (blocked cross-site storage),
      // this unfreezes the UI with an actionable error instead of hanging.
      //
      // App Check was held back for this click (see firebase.ts) so the
      // window could open at once. Start it as soon as the window has
      // focus, which is after it opened, so the token is fetched while the
      // user is choosing an account rather than after they come back. The
      // timer covers a browser that opens the window without moving focus.
      window.addEventListener('blur', ensureAppCheck, { once: true });
      setTimeout(ensureAppCheck, 3_000);
      const result = await withTimeout(signInWithPopup(auth, provider), 90_000);
      // Record consent for brand-new accounts (the provider already verified
      // the email address).
      if (getAdditionalUserInfo(result)?.isNewUser) {
        reportSignupCompleted(result.user);
        await recordTermsAcceptance(result.user.uid);
      }
    } catch (err: any) {
      // A blocked or unsupported popup still has a way forward: the redirect flow.
      if (
        err?.code === 'auth/popup-blocked' ||
        err?.code === 'auth/operation-not-supported-in-this-environment'
      ) {
        try {
          await signInWithRedirect(auth, provider);
          return;
        } catch (redirectErr: any) {
          err = redirectErr;
        }
      }
      setError(friendlyAuthError(err));
      setBusy(false);
    }
  };

  // Tracked from the click through the new-account follow-ups (see authFollowUp.ts).
  const handleGoogleAuth = () =>
    trackAuthFollowUp(handleProviderAuth(new GoogleAuthProvider(), setGoogleLoading));

  const handleAppleAuth = () => {
    const provider = new OAuthProvider('apple.com');
    // Apple only shares name and email on the very first authorization, and
    // only when asked; Firebase fills displayName from it for new accounts.
    provider.addScope('email');
    provider.addScope('name');
    return trackAuthFollowUp(handleProviderAuth(provider, setAppleLoading));
  };

  // Request a password reset email. This hits our server endpoint, which mints a
  // Firebase reset link and delivers it via Resend from reset@haveanothercherry.com.
  // An address with no account gets told so; the server answers 404 with the
  // message to show.
  const handleResetPassword = async () => {
    setError('');
    setInfo('');
    if (!email) {
      setError(t('auth.enterEmailToReset'));
      return;
    }
    setEmailLoading(true);
    try {
      const res = await fetch('/api/send-password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t('auth.resetSendFailed'));
      }
      setInfo(t('auth.resetSent', { email }));
    } catch (err: any) {
      // A fetch that never reached the server rejects with a TypeError whose
      // message is written for developers ("Failed to fetch").
      setError(
        err instanceof TypeError ? t('auth.offline') : err?.message || t('auth.resetSendFailed')
      );
    } finally {
      setEmailLoading(false);
    }
  };

  // Ask the server to mail a confirmation link. Failures are logged and dropped:
  // the account is already created by this point, and the user can be sent
  // another link later. Never surface this as a signup error.
  const sendVerificationEmail = async (user: FirebaseUser, displayName: string) => {
    try {
      const token = await user.getIdToken();
      await fetch('/api/send-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(displayName ? { name: displayName } : {}),
      });
    } catch (err) {
      console.error('Could not send the verification email', err);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (isReset) {
      await handleResetPassword();
      return;
    }

    if (!isLogin) {
      if (!passwordValid) {
        // Name the rule that failed rather than the whole policy. The one
        // people hit is the 15-character ceiling: a password manager pastes
        // 20 characters, the checklist quietly shows one unmet item, and the
        // policy sentence reads like the password is fine.
        const missing = PASSWORD_REQUIREMENTS.filter((req) => !passwordChecks[req.key]).map((req) =>
          passwordRequirementLabel(req.labelKey).toLowerCase()
        );
        setError(
          missing.length === 1
            ? t('auth.passwordNeedsOne', { rule: missing[0] })
            : t('auth.passwordNeedsMany', { rules: missing.join(', ') })
        );
        return;
      }
      if (!agreeTerms) {
        setError(t('auth.confirmTerms'));
        return;
      }
    }

    setEmailLoading(true);
    try {
      // Firebase App Check already protects the application.
      // Keep the custom reCAPTCHA assessment as telemetry only; it must not
      // prevent legitimate users from reaching Firebase Authentication.
      void verifyRecaptcha(isLogin ? 'LOGIN' : 'SIGNUP');
      await applyKeepSignedIn(keepSignedIn);
      if (isLogin) {
        await withTimeout(signInWithEmailAndPassword(auth, email, password), 30_000);
      } else {
        const userCred = await withTimeout(
          createUserWithEmailAndPassword(auth, email, password),
          30_000
        );
        if (name.trim()) {
          await updateProfile(userCred.user, { displayName: name.trim() });
        }
        await recordTermsAcceptance(userCred.user.uid);
        // The account is usable from here (verification is not a gate), so
        // this is the moment the sign-up completed.
        reportSignupCompleted(userCred.user);

        // Confirm the address for password signups. Google accounts skip this:
        // Google has already verified the address, and Firebase marks them
        // verified on creation, so the endpoint would no-op anyway.
        //
        // Deliberately not awaited into the UI. The auth listener swaps this
        // screen out the moment the account exists, so there is nothing left to
        // show a result on, and a slow or failed email must never be what stops
        // someone getting into the app they just signed up for.
        void trackAuthFollowUp(sendVerificationEmail(userCred.user, name.trim()));
      }
    } catch (err: any) {
      let message = friendlyAuthError(err);
      if (isLogin && isCredentialMismatch(err?.code)) {
        const account = await accountLookup(email);
        if (account && !account.exists) {
          message = t('auth.noAccount');
        } else if (account && account.exists && !account.providers.includes('password')) {
          // The address is real but was created through Google or Apple, so
          // there is no password to match: "doesn't match" would send them
          // off to reset a password they never had.
          message = t('auth.otherProvider');
        }
      }
      setError(message);
      setEmailLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-natural-sidebar flex flex-col font-sans">
      <nav className="w-full flex items-center justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4">
        <a
          href="https://haveanothercherry.com"
          className="flex items-center gap-2 min-h-11 rounded-full"
        >
          <CherryLogo className="h-7 w-7" />
          {/* The name hides on the narrowest phones, where it wrapped onto two lines beside the links. */}
          <span className="hidden min-[360px]:inline whitespace-nowrap font-display font-semibold text-natural-text tracking-tight">
            {t('common.brand')}
          </span>
        </a>
        <div className="flex items-center gap-4">
          <a
            href="https://haveanothercherry.com/blog"
            className="inline-flex items-center min-h-11 px-1 rounded-full text-sm font-medium text-natural-muted hover:text-natural-text transition-colors"
          >
            {t('auth.blog')}
          </a>
          <LanguageSelect compact />
        </div>
      </nav>

      <div className="flex-1 flex items-center justify-center p-4">
        <div className={`entry-card overflow-hidden relative max-w-sm`}>
          <div className="p-6 sm:p-8">
            <div className="text-center mb-8">
              <div className="inline-flex items-center justify-center mb-4">
                <CherryLogo className="h-14 w-14" />
              </div>
              <h1 className="text-2xl sm:text-3xl font-semibold font-display text-natural-text mb-1 tracking-tight">
                {t('common.brand')}
              </h1>
              {/* The motto (owner, November 20th 2026), directly under the name
                  the way the marketing site's footer carries it. It is where
                  the address haveanothercherry.com comes from, and it is never
                  the app's name. */}
              <p className="font-display italic font-medium text-base text-natural-dark-cherry mb-3">
                {t('common.motto')}
              </p>
              {/* The category line the marketing homepage carries above its
                  tagline (owner, November 8th 2026), so someone who lands here
                  first still learns what the app is. */}
              <p className="font-mono text-xs leading-relaxed text-natural-accent">
                {t('auth.categoryLine')}
              </p>
              {/* The marketing homepage's lead line (owner, December 16th 2026),
                  word for word, so the sign-in screen and the site say the
                  same thing. */}
              <p className="mt-3 text-sm leading-relaxed text-natural-muted">
                <Trans
                  i18nKey="auth.lead"
                  components={{ strong: <strong className="font-semibold text-natural-text" /> }}
                />
              </p>
            </div>

            {/* One narrow column at every width (owner, November 20th 2026):
              the Log in / Sign up switch, then Apple and Google, then the
              email form. The two-column layout it replaces put the Apple and
              Google buttons off to the right of the form on a wide screen. */}
            <div>
              <div>
                {/* Both ways in, side by side, in the same shape the marketing site
              uses. The old version put "Sign up" in a small text link below the
              fold of a phone screen, so arriving from a "Create an account"
              button meant hunting for the form you had already asked for. */}
                {isReset ? (
                  <div className="text-center mb-6">
                    <h2 className="text-sm font-semibold text-natural-text">
                      {t('auth.resetYourPassword')}
                    </h2>
                  </div>
                ) : (
                  <div
                    className="grid grid-cols-2 gap-1 p-1 mb-5 bg-natural-sidebar rounded-full"
                    role="tablist"
                  >
                    {(
                      [
                        ['login', t('auth.login')],
                        ['signup', t('auth.signup')],
                      ] as const
                    ).map(([mode, label]) => {
                      const active = isLogin === (mode === 'login');
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => switchMode(mode)}
                          className={`min-h-11 px-3 rounded-full font-mono text-xs transition-all cursor-pointer ${
                            active
                              ? 'bg-white text-natural-text font-medium shadow-sm'
                              : 'text-natural-muted hover:text-natural-text'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Apple and Google sit directly under the switch, ahead of the
                    email form, with the "or" rule between the two ways in. */}
                {!isReset && (
                  <>
                    <button
                      onClick={handleAppleAuth}
                      data-defer-appcheck
                      type="button"
                      disabled={loading}
                      className="btn-dark w-full mb-3"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 384 512" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"
                        />
                      </svg>
                      {appleLoading ? t('auth.waitingApple') : t('auth.continueApple')}
                    </button>

                    <button
                      onClick={handleGoogleAuth}
                      data-defer-appcheck
                      type="button"
                      disabled={loading}
                      className="btn-secondary w-full"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 24 24">
                        <path
                          fill="currentColor"
                          d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                        />
                        <path
                          fill="currentColor"
                          d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                        />
                        <path
                          fill="currentColor"
                          d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                        />
                        <path
                          fill="currentColor"
                          d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                        />
                      </svg>
                      {googleLoading ? t('auth.waitingGoogle') : t('auth.continueGoogle')}
                    </button>

                    <div className="relative my-5">
                      <div className="absolute inset-0 flex items-center">
                        <div className="w-full border-t border-natural-border"></div>
                      </div>
                      <div className="relative flex justify-center text-xs">
                        <span className="px-2 bg-white text-natural-muted">{t('common.or')}</span>
                      </div>
                    </div>
                  </>
                )}

                {error && (
                  <div className="notice notice-error mb-6" role="alert">
                    <AlertCircle aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}

                {info && (
                  <div className="notice notice-ok mb-6" role="status">
                    <CheckCircle2 aria-hidden="true" />
                    <span>{info}</span>
                  </div>
                )}

                <form
                  onSubmit={(e) => void trackAuthFollowUp(handleEmailAuth(e))}
                  onFocusCapture={requestRecaptcha}
                  onPointerDownCapture={requestRecaptcha}
                  className="space-y-4"
                >
                  {isReset && (
                    <p className="text-sm leading-relaxed text-natural-muted -mt-1">
                      {t('auth.resetExplainer')}
                    </p>
                  )}

                  {!isLogin && !isReset && (
                    <div>
                      <label className="field-label">{t('auth.name')}</label>
                      <div className="relative">
                        <User className="absolute left-3.5 top-1/2 -translate-y-1/2 text-natural-muted h-4 w-4 pointer-events-none" />
                        <input
                          type="text"
                          required
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          className="field pl-10"
                          placeholder={t('auth.name')}
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="field-label">{t('auth.email')}</label>
                    <div className="relative">
                      <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 text-natural-muted h-4 w-4 pointer-events-none" />
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        className="field pl-10"
                        placeholder={t('auth.emailPlaceholder')}
                      />
                    </div>
                  </div>

                  {!isReset && (
                    <div>
                      <label className="field-label">{t('auth.password')}</label>
                      <div className="relative">
                        <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 text-natural-muted h-4 w-4 pointer-events-none" />
                        <input
                          type="password"
                          required
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          className="field pl-10"
                          placeholder="••••••••"
                          minLength={isLogin ? undefined : 8}
                        />
                      </div>
                      {!isLogin && (
                        <div className="mt-2">
                          <p className="text-xs font-semibold text-natural-text mb-1.5">
                            {t('auth.createPasswordWith')}
                          </p>
                          <ul className="space-y-1">
                            {PASSWORD_REQUIREMENTS.map((req) => (
                              <li
                                key={req.key}
                                className={`flex items-center gap-2 text-xs leading-5 ${
                                  passwordChecks[req.key]
                                    ? 'text-natural-text'
                                    : error
                                      ? 'text-natural-primary font-semibold'
                                      : 'text-natural-muted'
                                }`}
                              >
                                {passwordChecks[req.key] ? (
                                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                ) : (
                                  <Circle
                                    className="h-3 w-3 shrink-0 opacity-60"
                                    aria-hidden="true"
                                  />
                                )}
                                {passwordRequirementLabel(req.labelKey)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {isLogin && (
                        <div className="text-right mt-1.5">
                          <button
                            type="button"
                            onClick={() => switchMode('reset')}
                            className="inline-flex items-center min-h-9 text-xs font-medium text-natural-primary hover:underline rounded-full"
                          >
                            {t('auth.forgotPassword')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {!isLogin && !isReset && (
                    <label className="flex items-start gap-2.5 text-xs leading-relaxed text-natural-muted cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={agreeTerms}
                        onChange={(e) => setAgreeTerms(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0"
                      />
                      <span>
                        <Trans
                          i18nKey="auth.ageAndAgree"
                          components={{
                            1: (
                              <button
                                type="button"
                                onClick={() => setLegalDoc('terms')}
                                className="font-semibold text-natural-primary hover:underline"
                              />
                            ),
                            3: (
                              <button
                                type="button"
                                onClick={() => setLegalDoc('privacy')}
                                className="font-semibold text-natural-primary hover:underline"
                              />
                            ),
                          }}
                        />
                        <span className="block mt-1.5" id="signup-notices-line">
                          {t('auth.noticesLine')}
                        </span>
                      </span>
                    </label>
                  )}

                  {!isReset && (
                    /* Applies to whichever way they sign in, email below or Google
                 further down: the handlers both read this one checkbox. */
                    <label className="flex items-start gap-2.5 text-xs leading-relaxed text-natural-muted cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={keepSignedIn}
                        onChange={(e) => setKeepSignedIn(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0"
                      />
                      <span>
                        <span className="font-semibold text-natural-text">
                          {t('auth.keepSignedInTitle')}
                        </span>{' '}
                        {t('auth.keepSignedInBody')}
                      </span>
                    </label>
                  )}

                  <button type="submit" disabled={loading} className="btn-primary w-full mt-2">
                    {emailLoading
                      ? t('common.pleaseWait')
                      : isReset
                        ? t('auth.sendResetLink')
                        : isLogin
                          ? t('auth.logInButton')
                          : t('auth.signUpButton')}
                  </button>
                </form>
              </div>
            </div>

            {isReset ? (
              <p className="text-center text-sm text-natural-muted mt-6">
                {t('auth.rememberedPassword')}{' '}
                <button
                  onClick={() => switchMode('login')}
                  className="inline-flex min-h-9 items-center text-natural-text hover:underline font-medium transition-colors"
                >
                  {t('auth.backToLogin')}
                </button>
              </p>
            ) : (
              !isLogin && (
                /* The same promise the marketing site makes at the moment of the
               click, repeated where the hesitation actually lands. Under it, the
               two official store badges (the same files the marketing site
               uses), for anyone who opened the web app on a phone and would
               rather have the native one. Same account either way. Google's
               artwork carries its own clear space inside the file, so it is set
               taller than Apple's for the two black plates to match. */
                <>
                  <p className="text-center font-mono text-xs leading-relaxed text-natural-accent mt-6">
                    <Trans
                      i18nKey="auth.freeNoCard"
                      components={{ strong: <strong className="font-semibold" /> }}
                    />
                  </p>
                  {/* The badges sit in one quiet card, like the store card on
                      the marketing homepage. The artwork itself is untouched. */}
                  <div className="mt-4 flex items-center justify-center gap-2.5 rounded-2xl border border-natural-border bg-natural-bg px-4 py-3">
                    <a
                      href="https://apps.apple.com/us/app/have-another-cherry/id6807625462"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex rounded-lg transition-opacity hover:opacity-90"
                    >
                      <img
                        src="/app-store-badge.svg"
                        alt={t('auth.appStoreAlt')}
                        width={120}
                        height={40}
                        className="h-10 w-auto"
                      />
                    </a>
                    <a
                      href="https://play.google.com/store/apps/details?id=com.situatedstrategies.have_another_cherry"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex rounded-lg transition-opacity hover:opacity-90"
                    >
                      <img
                        src="/google-play-badge.svg"
                        alt={t('auth.playAlt')}
                        width={155}
                        height={60}
                        className="-mx-1.5 -my-2.5 h-[60px] w-auto"
                      />
                    </a>
                  </div>
                  {/* The marketing hero's secondary action, "See how it works"
                      (owner, November 8th 2026), as a quiet link here so it never
                      competes with the form's own Sign up button. */}
                  <p className="mt-4 text-center text-sm">
                    <a
                      href="https://haveanothercherry.com/features"
                      className="font-medium text-natural-text underline underline-offset-2 hover:text-natural-primary transition-colors"
                    >
                      {t('auth.seeHowItWorks')}
                    </a>
                  </p>
                </>
              )
            )}
            {/* The floating reCAPTCHA badge sat on top of the form on phones, so
                it is hidden (index.css) and Google's required notice takes its
                place, in the words Google asks for. */}
            <p className="mt-6 text-center text-[11px] leading-relaxed text-natural-accent">
              <Trans
                i18nKey="auth.recaptcha"
                components={{
                  1: (
                    <a
                      href="https://policies.google.com/privacy"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2"
                    />
                  ),
                  3: (
                    <a
                      href="https://policies.google.com/terms"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2"
                    />
                  ),
                }}
              />
            </p>
          </div>
        </div>
      </div>

      {legalDoc && <LegalModal doc={legalDoc} onClose={() => setLegalDoc(null)} />}
    </div>
  );
}

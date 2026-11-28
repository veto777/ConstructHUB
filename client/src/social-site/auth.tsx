/**
 * Sign in / create an account on ConstructHUB Social's own host. The same auth backend as the main site
 * (server/auth.ts), with copy and fields for any business: a name, an email, a password and the business or
 * brand name. No trade or team-size questions. After sign-up the account verifies its email, signs in, and picks
 * a plan (./plans.tsx).
 *
 *   /auth                         sign in
 *   /auth?mode=signup[&plan=pro]  create an account (the plan is remembered for the plan picker)
 *   /auth?mode=forgot             ask for a password reset email
 *   /auth?mode=reset-password&token=…   the link in that email
 *   /auth?mode=2fa                the code step for an account with two-step sign-in
 */
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { isSocialPlanKey, SOCIAL_PLANS, SOCIAL_PRODUCT_NAME } from "@shared/social-plans";
import { mainSiteUrl } from "@/lib/site";
import { BTN_OUTLINE, BTN_PRIMARY, CARD, FIELD, Note, SocialPage, TEXT_LINK } from "./chrome";
import { trialLine } from "./plan-cards";

/** The plan a visitor picked on the landing or pricing page, kept for the plan picker after sign-up and email verification. */
const PLAN_KEY = "ch_social_plan";
export function rememberedPlan(): string | null {
  try { const p = window.localStorage.getItem(PLAN_KEY); return isSocialPlanKey(p) ? p : null; } catch { return null; }
}
export function rememberPlan(plan: string | null) {
  try { if (isSocialPlanKey(plan)) window.localStorage.setItem(PLAN_KEY, plan); else window.localStorage.removeItem(PLAN_KEY); } catch { /* private mode: the picker simply shows all three */ }
}

const ERRORS: Record<string, string> = {
  "invalid-token": "That link is not valid any more. Sign in, or ask for a new one.",
  "token-expired": "That link has expired. Sign in to get a new one.",
  "google-failed": "Google sign-in did not work. Try again, or use your email and password.",
  "google-unavailable": "Google sign-in is not available right now. Use your email and password.",
  "verification-failed": "We could not verify that email. Try the link again.",
};

type Mode = "signin" | "signup" | "forgot" | "reset-password" | "2fa" | "sent";

function Label({ text, children }: { text: string; children: React.ReactNode }) {
  return <label className="block space-y-1.5"><span className="text-[14px] font-semibold">{text}</span>{children}</label>;
}

export default function SocialAuthPage() {
  const search = useSearch();
  const [, navigate] = useLocation();
  const params = new URLSearchParams(search);
  const asked = params.get("mode");
  const [mode, setMode] = useState<Mode>(asked === "signup" || asked === "forgot" || asked === "reset-password" || asked === "2fa" ? asked : "signin");
  const [name, setName] = useState(""), [email, setEmail] = useState(""), [password, setPassword] = useState(""), [brand, setBrand] = useState(""), [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(ERRORS[params.get("error") ?? ""] ?? null);
  const [notice, setNotice] = useState<string | null>(null);
  const plan = params.get("plan");

  useEffect(() => { if (isSocialPlanKey(plan)) rememberPlan(plan); }, [plan]);
  // A new Google account is asked contractor questions on the main site ("mode=finish"); here nothing more is needed.
  useEffect(() => { if (asked === "finish") navigate("/", { replace: true }); }, [asked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { document.title = `${mode === "signup" ? "Create your account" : "Sign in"} — ${SOCIAL_PRODUCT_NAME}`; }, [mode]);

  const go = (m: Mode) => { setMode(m); setError(null); setNotice(null); };
  const signedIn = async () => { await queryClient.invalidateQueries({ queryKey: ["/api/auth/me"] }); navigate("/", { replace: true }); };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      if (mode === "signup") {
        await apiRequest("POST", "/api/auth/signup", { email, password, displayName: name.trim() || undefined, companyName: brand.trim() || undefined, next: "/" });
        setMode("sent");
      } else if (mode === "signin") {
        const r = await (await apiRequest("POST", "/api/auth/login", { email, password })).json();
        if (r?.requires2FA) { setMode("2fa"); return; }
        await signedIn();
      } else if (mode === "2fa") {
        await apiRequest("POST", "/api/auth/2fa/login", { code: code.trim() });
        await signedIn();
      } else if (mode === "forgot") {
        await apiRequest("POST", "/api/auth/forgot-password", { email });
        setNotice("If there is an account for that email, we sent a link to reset the password.");
      } else if (mode === "reset-password") {
        await apiRequest("POST", "/api/auth/reset-password", { token: params.get("token"), password });
        setPassword("");
        setMode("signin");
        setNotice("Your password is changed. Sign in with the new one.");
      }
    } catch (err) {
      setError(apiErrorMessage(err, "That did not work. Check what you entered and try again."));
    } finally {
      setBusy(false);
    }
  }

  const chosen = isSocialPlanKey(plan) ? plan : null;
  const title = { signin: "Sign in", signup: "Create your account", forgot: "Reset your password", "reset-password": "Choose a new password", "2fa": "Enter your code", sent: "Check your email" }[mode];

  return (
    <SocialPage testId="social-auth">
      <div className="mx-auto w-full max-w-md px-4 py-12 sm:py-16">
        <div className={`${CARD} p-6 sm:p-8`}>
          <h1 className="font-display text-[30px] font-semibold leading-tight" data-testid="text-social-auth-title">{title}</h1>
          {mode === "signup" && (
            <p className="mt-2 text-[15px] text-mkt-ink-soft" data-testid="text-social-auth-plan">
              {chosen ? `${SOCIAL_PLANS[chosen].name} plan. ${trialLine(chosen)} You pick the plan and enter a card after you verify your email.` : "Create the account first. You pick a plan after you verify your email."}
            </p>
          )}
          {mode === "sent" ? (
            <div className="mt-5 space-y-4">
              <Note tone="ok" testId="note-social-verify">We sent a link to {email}. Open it on this device to verify your email. It signs you in and takes you to the plans.</Note>
              <button type="button" className={`${BTN_OUTLINE} w-full`} onClick={() => go("signin")} data-testid="button-social-to-signin">Go to sign in</button>
            </div>
          ) : (
            <form onSubmit={submit} className="mt-5 space-y-4" noValidate={false}>
              {error && <Note tone="error" testId="note-social-auth-error">{error}</Note>}
              {notice && <Note tone="ok" testId="note-social-auth-notice">{notice}</Note>}
              {mode === "signup" && (
                <>
                  <Label text="Your name"><input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required maxLength={120} data-testid="input-social-name" /></Label>
                  <Label text="Business or brand name"><input className={FIELD} value={brand} onChange={(e) => setBrand(e.target.value)} autoComplete="organization" required maxLength={200} data-testid="input-social-brand" /></Label>
                </>
              )}
              {(mode === "signin" || mode === "signup" || mode === "forgot") && (
                <Label text="Email"><input className={FIELD} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required data-testid="input-social-email" /></Label>
              )}
              {(mode === "signin" || mode === "signup" || mode === "reset-password") && (
                <Label text={mode === "reset-password" ? "New password" : "Password"}>
                  <input className={FIELD} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "signin" ? "current-password" : "new-password"} required minLength={mode === "signin" ? undefined : 8} data-testid="input-social-password" />
                  {mode !== "signin" && <span className="block text-[13px] text-mkt-muted">At least 8 characters.</span>}
                </Label>
              )}
              {mode === "2fa" && (
                <Label text="The 6-digit code from your authenticator app"><input className={FIELD} value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required data-testid="input-social-code" /></Label>
              )}
              <button type="submit" className={`${BTN_PRIMARY} w-full`} disabled={busy} data-testid="button-social-auth-submit">
                {busy ? "One moment…" : { signin: "Sign in", signup: "Create account", forgot: "Send reset link", "reset-password": "Save new password", "2fa": "Sign in", sent: "" }[mode]}
              </button>
              {(mode === "signin" || mode === "signup") && (
                <>
                  <div className="flex items-center gap-3 text-[13px] text-mkt-muted"><span className="h-px flex-1 bg-mkt-rule" />or<span className="h-px flex-1 bg-mkt-rule" /></div>
                  <a href="/api/auth/google?next=%2F" className={`${BTN_OUTLINE} w-full`} data-testid="link-social-google">Continue with Google</a>
                </>
              )}
              {mode === "signup" && (
                <p className="text-[13px] leading-relaxed text-mkt-muted">
                  By creating an account you agree to the <a href={mainSiteUrl("/terms")} className={TEXT_LINK}>Terms</a> and the <a href={mainSiteUrl("/privacy")} className={TEXT_LINK}>Privacy Policy</a>.
                </p>
              )}
            </form>
          )}
          <div className="mt-6 space-y-2 border-t border-mkt-rule pt-5 text-[15px]">
            {mode === "signin" && <p>New here? <button type="button" className={TEXT_LINK} onClick={() => go("signup")} data-testid="button-social-to-signup">Create an account</button></p>}
            {mode === "signin" && <p><button type="button" className={TEXT_LINK} onClick={() => go("forgot")} data-testid="button-social-forgot">Forgot your password?</button></p>}
            {(mode === "signup" || mode === "forgot" || mode === "2fa" || mode === "reset-password") && <p>Have an account? <button type="button" className={TEXT_LINK} onClick={() => go("signin")} data-testid="button-social-back-signin">Sign in</button></p>}
            {mode === "signin" && <p className="text-[14px] text-mkt-muted">Already use ConstructHUB? The same email and password work here.</p>}
            {mode === "signup" && <p className="text-[14px] text-mkt-muted"><Link href="/pricing" className={TEXT_LINK}>See the plans</Link></p>}
          </div>
        </div>
      </div>
    </SocialPage>
  );
}

/**
 * ConstructHUB Social's own page chrome (social.<domain>): the wordmark, the header and footer of its public and
 * account pages, and the few shared pieces those pages are built from. The site's design system is reused as it
 * is — the `mkt-editorial` scope (Fraunces / Plus Jakarta Sans, paper, navy, orange; client/src/index.css).
 * Legal pages live on the main site; the footer links there.
 */
import type { ReactNode } from "react";
import { Link } from "wouter";
import { Check, Minus } from "lucide-react";
import { CHLogo } from "@/components/ch-logo";
import { mainSiteUrl } from "@/lib/site";
import { SOCIAL_PRODUCT_NAME } from "@shared/social-plans";

export const BTN_PRIMARY = "inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg bg-mkt-orange text-white text-[15px] font-semibold hover:bg-mkt-orange-hover transition-colors disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mkt-orange focus-visible:ring-offset-2 focus-visible:ring-offset-mkt-paper";
export const BTN_OUTLINE = "inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg border-2 border-mkt-ink bg-mkt-card text-mkt-ink text-[15px] font-semibold hover:bg-mkt-paper-2 transition-colors disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mkt-orange focus-visible:ring-offset-2 focus-visible:ring-offset-mkt-paper";
export const TEXT_LINK = "font-semibold text-mkt-orange-ink underline decoration-mkt-orange-soft decoration-2 underline-offset-[3px] hover:decoration-mkt-orange";
export const FIELD = "w-full h-11 rounded-lg border border-mkt-rule bg-mkt-card px-3 text-[15px] text-mkt-ink placeholder:text-mkt-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mkt-orange";
export const CARD = "rounded-2xl border border-mkt-rule bg-mkt-card";

/** The product's name as a mark: the ConstructHUB logo with "Social" beside it. */
export function SocialWordmark({ height = 30, href = "/" }: { height?: number; href?: string }) {
  return (
    <Link href={href} aria-label={`${SOCIAL_PRODUCT_NAME} home`} className="inline-flex items-center gap-2" data-testid="link-social-wordmark">
      <CHLogo height={height} />
      <span className="font-display text-[22px] font-semibold leading-none text-mkt-ink">Social</span>
    </Link>
  );
}

export type SocialNavUser = { email?: string | null; displayName?: string | null } | null | undefined;

/** The header: the wordmark, the public links, and Sign in / Start free trial (or the way into the app when signed in). */
export function SocialHeader({ user, hasAccess, onSignOut }: { user?: SocialNavUser; hasAccess?: boolean; onSignOut?: () => void }) {
  return (
    <header className="border-b border-mkt-rule bg-mkt-paper" data-testid="social-site-header">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <SocialWordmark />
        <nav aria-label="Main" className="flex items-center gap-1 sm:gap-2 text-[15px]">
          {!user && <Link href="/pricing" className="hidden sm:inline-flex h-10 items-center px-3 font-semibold text-mkt-ink-soft hover:text-mkt-ink" data-testid="link-social-nav-pricing">Pricing</Link>}
          {!user && <Link href="/auth" className="inline-flex h-10 items-center px-3 font-semibold text-mkt-ink-soft hover:text-mkt-ink" data-testid="link-social-nav-signin">Sign in</Link>}
          {!user && <Link href="/auth?mode=signup" className={`${BTN_PRIMARY} h-10 px-4`} data-testid="link-social-nav-trial">Start free trial</Link>}
          {user && hasAccess && <Link href="/social-media" className="inline-flex h-10 items-center px-3 font-semibold text-mkt-ink-soft hover:text-mkt-ink" data-testid="link-social-nav-app">Open the app</Link>}
          {user && <Link href="/settings" className="inline-flex h-10 items-center px-3 font-semibold text-mkt-ink-soft hover:text-mkt-ink" data-testid="link-social-nav-settings">Settings</Link>}
          {user && onSignOut && <button type="button" onClick={onSignOut} className="inline-flex h-10 items-center px-3 font-semibold text-mkt-ink-soft hover:text-mkt-ink" data-testid="button-social-signout">Sign out</button>}
        </nav>
      </div>
    </header>
  );
}

export function SocialFooter() {
  const link = "hover:text-mkt-ink transition-colors";
  return (
    <footer className="border-t border-mkt-rule bg-mkt-paper-2" data-testid="social-site-footer">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-8 text-[14px] text-mkt-muted sm:px-6 md:flex-row md:items-center md:justify-between">
        <div className="flex flex-col gap-1">
          <span className="font-semibold text-mkt-ink">{SOCIAL_PRODUCT_NAME}</span>
          <span>Made by <a href={mainSiteUrl("/")} className={link} data-testid="link-social-footer-main">ConstructHUB</a>. Questions: <a href="mailto:support@constructhub.us" className={link}>support@constructhub.us</a></span>
        </div>
        <nav aria-label="Legal" className="flex flex-wrap gap-x-5 gap-y-2">
          <Link href="/pricing" className={link} data-testid="link-social-footer-pricing">Pricing</Link>
          <a href={mainSiteUrl("/privacy")} className={link} data-testid="link-social-footer-privacy">Privacy</a>
          <a href={mainSiteUrl("/terms")} className={link} data-testid="link-social-footer-terms">Terms</a>
          <a href={mainSiteUrl("/data-deletion")} className={link} data-testid="link-social-footer-data-deletion">Data deletion</a>
        </nav>
      </div>
    </footer>
  );
}

/** One page of the social site: the scope, the header, the content, the footer. */
export function SocialPage({ children, user, hasAccess, onSignOut, testId }: { children: ReactNode; user?: SocialNavUser; hasAccess?: boolean; onSignOut?: () => void; testId: string }) {
  return (
    <div className="mkt-editorial flex min-h-screen flex-col bg-mkt-paper text-mkt-ink" data-testid={testId}>
      <SocialHeader user={user} hasAccess={hasAccess} onSignOut={onSignOut} />
      <main className="flex-1">{children}</main>
      <SocialFooter />
    </div>
  );
}

export function Section({ children, className = "", id }: { children: ReactNode; className?: string; id?: string }) {
  return <section id={id} className={`mx-auto max-w-6xl px-4 sm:px-6 ${className}`}>{children}</section>;
}

/** A yes / no cell of the comparison table. */
export function YesNo({ on }: { on: boolean }) {
  return on
    ? <span className="inline-flex items-center gap-1.5 text-mkt-ink"><Check className="h-4 w-4 text-mkt-orange-ink" aria-hidden="true" /><span className="sr-only">Included</span></span>
    : <span className="inline-flex items-center text-mkt-muted"><Minus className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Not included</span></span>;
}

/** A notice inside an account page. */
export function Note({ tone = "info", children, testId }: { tone?: "info" | "error" | "ok"; children: ReactNode; testId?: string }) {
  const tones = { info: "border-mkt-rule bg-mkt-paper-2 text-mkt-ink-soft", error: "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100", ok: "border-mkt-orange-soft bg-mkt-card text-mkt-ink" };
  return <p role={tone === "error" ? "alert" : "status"} className={`rounded-lg border px-3 py-2.5 text-[14px] leading-relaxed ${tones[tone]}`} data-testid={testId}>{children}</p>;
}

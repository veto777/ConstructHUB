/**
 * ConstructHUB Social — everything the browser shows on social.<domain> (client/src/lib/site.ts isSocialSite()).
 * App.tsx hands the whole tab over to this router, so none of the main site's routes, sidebar or sales pages
 * exist here.
 *
 *   signed out   /            the landing page          /pricing   the plans
 *                /auth        sign in / create account  (an app path sends the visitor to /auth)
 *   signed in    no plan  →   the plan picker, whatever the address (never the contractor landing page)
 *                with one →   / is the Social suite (/social-media/*), inside the tool shell with the product's
 *                             own wordmark; /welcome (first brand → accounts → first post), /brands, /settings,
 *                             /plans (change plan), /agency (Agency: team and clients)
 *                a seat   →   a member of an Agency owner's workspace needs no plan: the workspace list, then the
 *                             suite on the owner's brands (the server decides which, on every request)
 *   any other path belongs to the main site: the browser is sent to the same path there.
 */
import { Suspense, useEffect, useState, type ReactNode } from "react";
import { Link, Redirect, useLocation, useSearch } from "wouter";
import { Settings } from "lucide-react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { lazyPage, PageLoading } from "@/lib/lazy-page";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { mainSiteUrl } from "@/lib/site";
import { ProductToolLayout } from "@/components/tool/product-shell";
import { socialNav } from "@/components/social-tool/nav";
import { NotificationBell } from "@/components/account-security";
import { RecentAuthModal } from "@/components/recent-auth";
import { ThemeToggle } from "@/components/theme-toggle";
import { SOCIAL_PLANS, SOCIAL_PRODUCT_NAME, socialPlanForFeature, socialPriceLabel } from "@shared/social-plans";
import { SOCIAL_ROUTE_META, isSocialSitePath } from "@shared/social-site";
import SocialLandingPage from "./landing";
import { useSocialAccount, type SocialAccount } from "./use-social-account";

const SocialPricingPage = lazyPage(() => import("./pricing"));
const SocialAuthPage = lazyPage(() => import("./auth"));
const SocialPlansPage = lazyPage(() => import("./plans"));
const SocialWelcomePage = lazyPage(() => import("./welcome"));
const SocialSettingsPage = lazyPage(() => import("./settings"));
const SocialBrandsPage = lazyPage(() => import("./brands"));
const SocialMediaPage = lazyPage(() => import("@/pages/social-media"));
const AgencyPage = lazyPage(() => import("@/pages/agency"));

type Me = { id: number; email?: string | null; displayName?: string | null; companyName?: string | null } | null | undefined;

const Loading = () => (
  <div className="flex h-screen items-center justify-center bg-background" data-testid="social-site-loading">
    <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
  </div>
);

/** A path the product does not have: the same path on the main site. */
function ToMainSite({ path }: { path: string }) {
  useEffect(() => { window.location.replace(mainSiteUrl(path)); }, [path]);
  return <Loading />;
}

export async function signOutOfSocial() {
  try { await apiRequest("POST", "/api/auth/logout"); } catch { /* the session is gone either way */ }
  queryClient.clear();
  window.location.assign("/");
}

/** The page's title and canonical link on a public page (the server wrote the same into the HTML it sent). */
function usePublicHead(path: string, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const meta = SOCIAL_ROUTE_META[path];
    if (!meta) return;
    document.title = meta.title;
    document.querySelector('meta[name="description"]')?.setAttribute("content", meta.description);
    const canonical = document.querySelector('link[rel="canonical"]');
    // Only the real host names itself; a forced local preview keeps what the server sent.
    if (canonical && window.location.hostname.startsWith("social.")) canonical.setAttribute("href", `${window.location.origin}${path}`);
  }, [path, enabled]);
}

/** The Social suite's frame: the shared tool shell with the product's wordmark and its own controls and footer. */
function SocialShell({ children, seat = false, team = false }: { children: ReactNode; seat?: boolean; team?: boolean }) {
  const controls = (
    <>
      <NotificationBell />
      <Link href="/settings" data-testid="link-header-settings" aria-label="Settings"
        className="inline-flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
        <Settings className="h-4 w-4" />
      </Link>
      <ThemeToggle />
    </>
  );
  const footer = (
    <footer className="flex flex-wrap items-center justify-center gap-x-2 gap-y-2 border-t border-border/30 px-4 py-4 text-xs text-muted-foreground" data-testid="footer-social-app">
      {!seat && <><Link href="/brands" className="transition-colors hover:text-foreground" data-testid="link-social-app-brands">Brands</Link>
      <span className="mx-2 text-border">&middot;</span></>}
      {(seat || team) && <><Link href="/agency" className="transition-colors hover:text-foreground" data-testid="link-social-app-workspace">{seat ? "Workspace" : "Team and clients"}</Link>
      <span className="mx-2 text-border">&middot;</span></>}
      <Link href="/settings" className="transition-colors hover:text-foreground">Settings</Link>
      <span className="mx-2 text-border">&middot;</span>
      <a href="mailto:support@constructhub.us" className="transition-colors hover:text-foreground">support@constructhub.us</a>
      <span className="mx-2 text-border">&middot;</span>
      <a href={mainSiteUrl("/terms")} className="transition-colors hover:text-foreground">Terms</a>
      <span className="mx-2 text-border">&middot;</span>
      <a href={mainSiteUrl("/privacy")} className="transition-colors hover:text-foreground">Privacy</a>
      <span className="mx-2 text-border">&middot;</span>
      <a href={mainSiteUrl("/data-deletion")} className="transition-colors hover:text-foreground">Data deletion</a>
    </footer>
  );
  return (
    <SidebarProvider defaultOpen={false}>
      <ProductToolLayout config={socialNav()} actions={controls} footer={footer}>
        <Suspense fallback={<PageLoading />}>{children}</Suspense>
      </ProductToolLayout>
    </SidebarProvider>
  );
}

/** Auto mode on a plan without the writing help: what it does and the plan that has it, instead of a refused save. */
function WritingUpgrade({ account }: { account: SocialAccount }) {
  const plan = SOCIAL_PLANS[socialPlanForFeature("writing")];
  return (
    <div className="mx-auto max-w-2xl p-6" data-testid="social-writing-upgrade">
      <h1 className="text-xl font-semibold">Auto mode</h1>
      <p className="mt-3 text-sm text-muted-foreground">
        Auto mode drafts posts for you on a schedule, from what you tell it about your business and from examples of how you write. Each draft can wait for you to approve it, or go out on its own.
      </p>
      <p className="mt-3 text-sm" data-testid="text-social-writing-plan">
        It comes with the {plan.name} plan ({socialPriceLabel(plan.key)} a month){account.planName ? `. You are on ${account.planName}` : ""}.
      </p>
      <Link href="/plans" className="mt-4 inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground" data-testid="link-social-writing-plans">See the plans</Link>
    </div>
  );
}

/** No plan of their own, but a seat in an Agency owner's workspace: open it (the owner's plan covers the seat). */
function SeatWorkspaces({ seats }: { seats: NonNullable<SocialAccount["team"]>["seats"] }) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const open = async (owner: number) => {
    setBusy(owner); setError("");
    try {
      await apiRequest("POST", "/api/agency/workspace", { owner });
      queryClient.clear();
      window.location.assign("/social-media");
    } catch { setError("That workspace could not be opened. Ask its owner to check your access."); setBusy(null); }
  };
  return (
    <div className="mx-auto max-w-xl p-6" data-testid="social-seat-workspaces">
      <h1 className="text-xl font-semibold">{SOCIAL_PRODUCT_NAME}</h1>
      <p className="mt-3 text-sm text-muted-foreground">You are on the team of {seats.length === 1 ? "this workspace" : "these workspaces"}. Open one to work on its brands. Its owner's plan covers you.</p>
      <ul className="mt-4 space-y-2">
        {seats.map((w) => (
          <li key={w.owner} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4" data-testid={`social-seat-${w.owner}`}>
            <span className="min-w-0"><span className="font-medium">{w.name}</span> <span className="text-sm text-muted-foreground">· your role: {w.role}</span></span>
            <button type="button" disabled={busy !== null} onClick={() => void open(w.owner)} className="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60" data-testid={`button-open-seat-${w.owner}`}>{busy === w.owner ? "Opening…" : "Open"}</button>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <p className="mt-6 text-sm text-muted-foreground">
        Want brands of your own? <Link href="/plans" className="underline">See the plans</Link>. <button type="button" className="underline" onClick={() => void signOutOfSocial()}>Sign out</button>
      </p>
    </div>
  );
}

export default function SocialSiteApp({ user }: { user: Me }) {
  // One verification dialog above every Social route: /plans and /settings render outside SocialShell, and a
  // `reauth: true` answer there must still find the listener — with none mounted, apiRequest waits forever.
  return (
    <>
      <RecentAuthModal />
      <SocialSiteRoutes user={user} />
    </>
  );
}

function SocialSiteRoutes({ user }: { user: Me }) {
  const [location] = useLocation();
  const search = useSearch();
  const account = useSocialAccount(!!user);
  const isPublic = location === "/" || location === "/pricing";
  usePublicHead(location, !user && isPublic);
  useEffect(() => {
    if (user && (location === "/social-media" || location.startsWith("/social-media/") || location === "/agency")) document.title = `Social Media — ${SOCIAL_PRODUCT_NAME}`;
  }, [user, location]);

  const full = `${location}${search ? `?${search}` : ""}`;
  if (!isSocialSitePath(location)) return <ToMainSite path={full} />;

  const page = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

  if (!user) {
    if (location === "/") return <SocialLandingPage />;
    if (location === "/pricing") return page(<SocialPricingPage />);
    if (location === "/auth") return page(<SocialAuthPage />);
    return <Redirect to="/auth" />;
  }

  const params = new URLSearchParams(search);
  // A password-reset link opened while signed in still shows the reset form.
  if (location === "/auth") return params.get("mode") === "reset-password" ? page(<SocialAuthPage />) : <Redirect to="/" />;
  if (account.isLoading) return <Loading />;
  const acct = account.data;
  const own = { user, account: acct, onSignOut: signOutOfSocial };

  if (location === "/pricing") return page(<SocialPricingPage user={user} hasAccess={acct?.access.active} onSignOut={signOutOfSocial} />);
  if (location === "/settings") return page(<SocialSettingsPage {...own} />);
  if (location === "/plans") return page(<SocialPlansPage {...own} />);

  // A team member with an Agency owner's workspace open works on that owner's brands, on the owner's plan: no plan
  // picker, no brands or billing of the owner's. Which brands and which actions is the server's answer, per request.
  const seats = acct?.team?.seats ?? [];
  const seat = acct?.team?.acting ?? null;
  if (seat) {
    if (location === "/agency") return <SocialShell seat><AgencyPage /></SocialShell>;
    if (!location.startsWith("/social-media")) return <Redirect to="/social-media" />;
    return <SocialShell seat><SocialMediaPage /></SocialShell>;
  }

  // No plan (or the subscription could not be read): the plan picker — except right after checkout, where the
  // getting-started page waits for Stripe's confirmation — and except for a team member, who picks the workspace.
  if (!acct?.access.active) {
    if (location === "/welcome" && params.get("checkout") === "success") return page(<SocialWelcomePage {...own} />);
    if (seats.length) return page(<SeatWorkspaces seats={seats} />);
    return page(<SocialPlansPage {...own} />);
  }

  const noBrands = acct.access.brands.used === 0;
  if (location === "/welcome") return page(<SocialWelcomePage {...own} />);
  if (location === "/brands") return page(<SocialBrandsPage {...own} />);
  if (location === "/") return <Redirect to={noBrands ? "/welcome" : "/social-media"} />;
  if (location === "/agency") {
    // An account with a plan of its own and a seat elsewhere switches workspace here too.
    if (!acct.access.features.team && !seats.length) return <Redirect to="/settings" />;
    return <SocialShell team><AgencyPage /></SocialShell>;
  }
  // The suite works on a brand: with none yet, start with the first one.
  if (noBrands && location !== "/social-media/guides") return <Redirect to="/welcome" />;
  if (location === "/social-media/auto" && !acct.access.features.writing) return <SocialShell><WritingUpgrade account={acct} /></SocialShell>;
  return <SocialShell team={acct.access.features.team || seats.length > 0}><SocialMediaPage /></SocialShell>;
}

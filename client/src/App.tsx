import { SocialLinks } from "@/components/social-links";
import { PaymentNeededBanner } from "@/components/payment-needed-banner";
import { NotificationBell } from "@/components/account-security";
import { AdminLandingLink } from "@/components/admin-landing-link";
import { CALL_ASSISTANT_INTRO_PREVIEW_PATH, FEATURES_PATH, featurePageBySlug } from "@shared/feature-pages";
import { RecentAuthModal } from "@/components/recent-auth";
import { Switch, Route, useLocation, Link, Redirect } from "wouter";
import { Suspense, useEffect, type ComponentType } from "react";
import { lazyPage, PageLoading } from "@/lib/lazy-page";
import { PublicPageHeader } from "@/components/public-page-chrome";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { ConfirmHost } from "@/components/confirm-dialog";
import { CheckoutPausedHost } from "@/components/checkout-paused-form";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { CrmSidebar } from "@/components/crm-sidebar";
import { CrmFrame, CrmToolLayout } from "@/components/crm-tool/layout";
import { CrmPaywall } from "@/components/crm-plans";
import { CrmRibbon } from "@/components/crm-ribbon";
import { ReconcilePrompts } from "@/components/reconcile-prompt";
import { CrmAccessGate } from "@/components/crm-access";
import { AppTabBar } from "@/components/app-tabbar";
import { inNativeApp } from "@/lib/app-shell";
import { CrmNotificationsBell } from "@/components/crm-notifications-bell";
import { CookieConsent } from "@/components/cookie-consent";
import { ThemeProvider } from "@/components/theme-provider";
import { ThemeToggle } from "@/components/theme-toggle";
import { CartProvider } from "@/contexts/cart-context";
import { CartSheet } from "@/components/cart-sheet";
import { Settings } from "lucide-react";
import NotFound from "@/pages/not-found";
import AuthPage from "@/pages/auth";
import LandingPage from "@/pages/landing";
import PricingPage from "@/pages/pricing";
import CallAssistantLandingPage from "@/pages/call-assistant-landing";
import { FeaturesCataloguePage, FeaturePageRoute, FeatureAdLanding, LegacyLanding } from "@/pages/features";
import { ToolRouteGate } from "@/components/tool-route-gate";
import { PlatformPlanGate } from "@/components/platform-plan-gate";
import { CrmLogo } from "@/components/crm-logo";
import { isPortal, isClientPortal, isSocialSite, marketingUrl, portalUrl } from "@/lib/site";
import HomePage from "@/pages/home";
import AdsConsultantChat from "@/components/ads-consultant-chat";
import HubWidget from "@/components/hub/hub-widget";
import { SHOW_COMPETITOR_INTEL, SHOW_GOOGLE_REVIEWS } from "@/lib/features";
import { signedOutLanding } from "@/lib/signed-out-landing";
import { featureVisible } from "@/components/feature-landing/feature-landing";
import { copyrightNotice } from "@/lib/marketing";
import { reportIssueHref } from "@/lib/report-issue-link";
import { useSeoHead } from "@/lib/seo-head";
import { SeoToolLayout } from "@/components/seo-tool/layout";
import { ProductToolLayout, shelledToolFor } from "@/components/tool/product-shell";
import { pageMetaFor } from "@shared/route-meta";
import { appPageTitle, crmPageTitle } from "@/lib/page-titles";

// Every other page loads on demand too (2026-10-13): the whole app shipped as one 1.2 MB script, and a
// Meta ad click on a phone waited 8-15 s before the landing page drew anything. Only the pages a
// signed-out visitor lands on (home, features, Call Assistant, pricing, sign-in) stay in the first download.
const AgencyPage = lazyPage(() => import("@/pages/agency"));
const GoogleProfilePage = lazyPage(() => import("@/pages/google-profile"));
const InvitePage = lazyPage(() => import("@/pages/invite"));
const CloudflarePage = lazyPage(() => import("@/pages/site-connections").then((m) => ({ default: m.CloudflarePage })));
const SearchConsolePage = lazyPage(() => import("@/pages/site-connections").then((m) => ({ default: m.SearchConsolePage })));
const SocialMediaPage = lazyPage(() => import("@/pages/social-media"));
// ConstructHUB Social on its own host (social.<domain>): its own router, pages and chrome (client/src/social-site/).
const SocialSiteApp = lazyPage(() => import("@/social-site/app"));
const YelpPage = lazyPage(() => import("@/pages/yelp"));
const GuidesPage = lazyPage(() => import("@/pages/guides"));
const TutorialsPage = lazyPage(() => import("@/pages/tutorials"));
const SiteScanPage = lazyPage(() => import("@/pages/site-scan"));
const FreeSiteScanPage = lazyPage(() => import("@/pages/site-scan").then((m) => ({ default: m.FreeSiteScanPage })));
const SharedSiteScanPage = lazyPage(() => import("@/pages/site-scan").then((m) => ({ default: m.SharedSiteScanPage })));
const SearchPage = lazyPage(() => import("@/pages/search"));
const DatabasesPage = lazyPage(() => import("@/pages/databases"));
const SchedulesPage = lazyPage(() => import("@/pages/schedules"));
const HistoryPage = lazyPage(() => import("@/pages/history"));
const PropertyPage = lazyPage(() => import("@/pages/property"));
const PhotosPage = lazyPage(() => import("@/pages/photos"));
const GmbMonitorPage = lazyPage(() => import("@/pages/gmb-monitor"));
const RankingGridPage = lazyPage(() => import("@/pages/ranking-grid"));
const CompetitorsPage = lazyPage(() => import("@/pages/competitors"));
const GbpContentPage = lazyPage(() => import("@/pages/gbp-content"));
const DirectoriesPage = lazyPage(() => import("@/pages/directories"));
const AdminDirectoriesPage = lazyPage(() => import("@/pages/admin-directories"));
const ListingEditorPage = lazyPage(() => import("@/pages/listing-editor"));
const DomainsPage = lazyPage(() => import("@/pages/domains"));
const MailAlertsPage = lazyPage(() => import("@/pages/mail-alerts"));
const PermitAlertsPage = lazyPage(() => import("@/pages/permit-alerts"));
const LocationsPage = lazyPage(() => import("@/pages/locations"));
const MasterClassPage = lazyPage(() => import("@/pages/master-class"));
const ReinstatementPage = lazyPage(() => import("@/pages/reinstatement"));
const CompliancePage = lazyPage(() => import("@/pages/compliance"));
const ResearchOrderPage = lazyPage(() => import("@/pages/compliance-research"));
const ResearchCoveragePage = lazyPage(() => import("@/pages/compliance-research-coverage"));
const ResearchOrderStatusPage = lazyPage(() => import("@/pages/compliance-research").then((m) => ({ default: m.ResearchOrderStatusPage })));
const GoogleBusinessPage = lazyPage(() => import("@/pages/google-business"));
const AdsManagerPage = lazyPage(() => import("@/pages/ads-manager"));
const GoogleAdsPage = lazyPage(() => import("@/pages/google-ads"));
const GoogleAdsGuidePage = lazyPage(() => import("@/pages/google-ads-guide"));
const GoogleAdsGuideSectionPage = lazyPage(() => import("@/pages/google-ads-guide-section"));
const GoogleAdFraudPage = lazyPage(() => import("@/pages/google-ad-fraud"));
const LsaGuidePage = lazyPage(() => import("@/pages/lsa-guide"));
const LsaLeadsPage = lazyPage(() => import("@/pages/lsa-leads"));
const DfyCataloguePage = lazyPage(() => import("@/pages/done-for-you").then((m) => ({ default: m.DfyCataloguePage })));
const DfyPageRoute = lazyPage(() => import("@/pages/done-for-you").then((m) => ({ default: m.DfyPageRoute })));
const SettingsPage = lazyPage(() => import("@/pages/settings"));
const DevelopersPage = lazyPage(() => import("@/pages/developers"));
const IpTrackerPage = lazyPage(() => import("@/pages/ip-tracker"));
const CrmGatewayPage = lazyPage(() => import("@/pages/crm-gateway"));
const GetStartedPage = lazyPage(() => import("@/pages/get-started"));
const VpnShieldPage = lazyPage(() => import("@/pages/vpn-shield"));
const ContractSignPage = lazyPage(() => import("@/pages/contract-sign"));
const GoogleReviewsPage = lazyPage(() => import("@/pages/google-reviews"));
const ReviewFeedbackPage = lazyPage(() => import("@/pages/review-feedback"));
const ReviewUnsubscribePage = lazyPage(() => import("@/pages/review-unsubscribe"));
const PrivacyPolicyPage = lazyPage(() => import("@/pages/privacy-policy"));
const DataDeletionPage = lazyPage(() => import("@/pages/data-deletion"));
const TermsOfUsePage = lazyPage(() => import("@/pages/terms-of-use"));
const CrmTermsPage = lazyPage(() => import("@/pages/crm-legal").then((m) => ({ default: m.CrmTermsPage })));
const CrmPrivacyPage = lazyPage(() => import("@/pages/crm-legal").then((m) => ({ default: m.CrmPrivacyPage })));
const MediaLibraryPage = lazyPage(() => import("@/pages/media-library"));
const LsaAccountManagerPage = lazyPage(() => import("@/pages/lsa-account-manager"));
// Pages only the CRM portal, the client portal, a customer's document link or a platform admin opens load
// on demand, so the marketing pages (and every signed-out visitor) don't download them.
const AdminFeaturePagesPage = lazyPage(() => import("@/pages/admin-feature-pages"));
const SeoOverviewPage = lazyPage(() => import("@/pages/seo"));
const SeoDashboardPage = lazyPage(() => import("@/pages/seo/dashboard"));
const SeoKeywordsPage = lazyPage(() => import("@/pages/seo/keywords"));
const SeoExplorerPage = lazyPage(() => import("@/pages/seo/explorer"));
const SeoAuditPage = lazyPage(() => import("@/pages/seo/audit"));
const SeoAlertsPage = lazyPage(() => import("@/pages/seo/alerts"));
const SeoMentionsPage = lazyPage(() => import("@/pages/seo/mentions-page"));
const SeoUsagePage = lazyPage(() => import("@/pages/seo/usage"));
const SeoReportsPage = lazyPage(() => import("@/pages/seo/reports"));
const SeoAiPage = lazyPage(() => import("@/pages/seo/ai"));
const SeoBatchPage = lazyPage(() => import("@/pages/seo/batch"));
const SeoLocalGridPage = lazyPage(() => import("@/pages/seo/grid"));
const SeoPlanPage = lazyPage(() => import("@/pages/seo/plan"));
const SeoContentPage = lazyPage(() => import("@/pages/seo/content"));
const SeoBacklinksPage = lazyPage(() => import("@/pages/seo/backlinks"));
const SeoCompetitorsPage = lazyPage(() => import("@/pages/seo/competitors"));
const AdminAccessPage = lazyPage(() => import("@/pages/admin-access"));
const AdminCodeApiPage = lazyPage(() => import("@/pages/admin-code-api"));
const AdminIssuesPage = lazyPage(() => import("@/pages/admin-issues"));
const AdminReputationPage = lazyPage(() => import("@/pages/admin-reputation"));
const ReputationPage = lazyPage(() => import("@/pages/reputation"));
const AdminProposalsPage = lazyPage(() => import("@/pages/admin-proposals"));
const AdminBacklinksPage = lazyPage(() => import("@/pages/admin-backlinks"));
const AdminPartnershipsPage = lazyPage(() => import("@/pages/admin-partnerships"));
const AdminPartnerPricingPage = lazyPage(() => import("@/pages/admin-partner-pricing"));
const AdminPressPage = lazyPage(() => import("@/pages/admin-press"));
const PressReleasesPage = lazyPage(() => import("@/pages/press-releases"));
const MyReputationPage = lazyPage(() => import("@/pages/my-reputation"));
const AdminTicketsPage = lazyPage(() => import("@/pages/admin-tickets"));
const AdminReferralsPage = lazyPage(() => import("@/pages/admin-referrals"));
const AdminYoutubePage = lazyPage(() => import("@/pages/admin-youtube"));
const AdminSalesAgentsPage = lazyPage(() => import("@/pages/admin-sales-agents"));
// "Report an issue" (every footer): the platform page, and the same page inside the CRM frame.
const ReportIssuePage = lazyPage(() => import("@/pages/report-issue"));
const CrmReportIssuePage = lazyPage(() => import("@/pages/report-issue").then((m) => ({ default: m.CrmReportIssuePage })));
const CrmTeamPage = lazyPage(() => import("@/pages/crm-team"));
const CrmJoinPage = lazyPage(() => import("@/pages/crm-join"));
const CrmHomePage = lazyPage(() => import("@/pages/crm-home"));
const CrmSchedulePage = lazyPage(() => import("@/pages/crm-schedule"));
const CrmInboxPage = lazyPage(() => import("@/pages/crm-inbox"));
const CrmCallAssistantPage = lazyPage(() => import("@/pages/crm-call-assistant"));
const CrmClientsPage = lazyPage(() => import("@/pages/crm-clients"));
const CrmLeadsPage = lazyPage(() => import("@/pages/crm-leads"));
const CrmClientPage = lazyPage(() => import("@/pages/crm-client"));
const CrmPaymentsPage = lazyPage(() => import("@/pages/crm-payments"));
const CrmEstimatesPage = lazyPage(() => import("@/pages/crm-estimates"));
const CrmEstimateNewPage = lazyPage(() => import("@/pages/crm-estimate-new"));
const CrmEstimateDetailPage = lazyPage(() => import("@/pages/crm-estimate-detail"));
const CrmInvoicesPage = lazyPage(() => import("@/pages/crm-invoices"));
const CrmPipelinePage = lazyPage(() => import("@/pages/crm-pipeline"));
const CrmPriceBookPage = lazyPage(() => import("@/pages/crm-pricebook"));
const CrmProjectPage = lazyPage(() => import("@/pages/crm-project"));
const CrmSettingsPage = lazyPage(() => import("@/pages/crm-settings"));
const AccountDeletePage = lazyPage(() => import("@/pages/account-delete"));
const SupportPage = lazyPage(() => import("@/pages/support"));
const CrmIntegrationsPage = lazyPage(() => import("@/pages/crm-integrations"));
const CrmReportsPage = lazyPage(() => import("@/pages/crm-reports"));
const CrmPhotosPage = lazyPage(() => import("@/pages/crm-photos"));
const CrmMigratePage = lazyPage(() => import("@/pages/crm-migrate"));
const CrmAdminPage = lazyPage(() => import("@/pages/crm-admin"));
const PublicEstimatePage = lazyPage(() => import("@/pages/public-estimate"));
const PublicPortalPage = lazyPage(() => import("@/pages/public-portal"));
const PublicInvoicePage = lazyPage(() => import("@/pages/public-invoice"));
const PublicChangeOrderPage = lazyPage(() => import("@/pages/public-change-order"));
const PublicLeadFormPage = lazyPage(() => import("@/pages/public-lead-form"));
const PublicProposalPage = lazyPage(() => import("@/pages/public-proposal"));
const ClientPortalPage = lazyPage(() => import("@/pages/client-portal"));
// JobCam: job-site photos/video (feeds, camera, the client-facing share page).
const JobcamRecentPage = lazyPage(() => import("@/pages/jobcam/index"));
const JobcamProjectPage = lazyPage(() => import("@/pages/jobcam/project"));
const JobcamCapturePage = lazyPage(() => import("@/pages/jobcam/capture"));
const JobcamSharePage = lazyPage(() => import("@/pages/jobcam/share"));

/**
 * The old one-off landing pages, retired into /features/<slug>: the old URLs
 * stay and replace themselves with the feature page (LegacyLanding in
 * pages/features.tsx).
 */
const PermitsLanding = () => <LegacyLanding featureKey="permits" />;
const GoogleAdsLanding = () => <LegacyLanding featureKey="clickGuard" />;
const CompetitorsLanding = () => <LegacyLanding featureKey="competitors" />;
const MasterClassLanding = () => <LegacyLanding featureKey="masterClass" />;

/** /signup and /register (typed by people and used in old ad links) → the sign-up form, keeping utm and other params. */
function SignupRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    q.set("mode", "signup");
    setLocation(`/auth?${q.toString()}`, { replace: true });
  }, [setLocation]);
  return null;
}

/** The old à-la-carte tools page: single features are add-ons on /pricing now. */
function IndividualPricingRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => { setLocation("/pricing#add-ons", { replace: true }); }, [setLocation]);
  return null;
}

/** /settings/billing[?billing=invoices] → the shell's Billing section (its inner tab = ?tab=invoices…). */
function SettingsBillingRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get("billing");
    const tab = view && ["invoices", "payment-methods", "purchases", "subscriptions"].includes(view) ? view : "billing";
    setLocation(`/settings?tab=${tab}`, { replace: true });
  }, [setLocation]);
  return null;
}

/** /settings/api[?api=usage|webhooks] → the shell's API keys / API usage section (webhooks are under API keys). */
function SettingsApiRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get("api");
    setLocation(`/settings?tab=${view === "usage" ? "api-usage" : view === "webhooks" ? "webhooks" : "api-keys"}`, { replace: true });
  }, [setLocation]);
  return null;
}

/** On the CRM host: the Call Assistant moved to the platform; keep the query (tab, call, view). */
function CallAssistantMovedRedirect() {
  useEffect(() => {
    // The iPhone apps sell nothing: don't bounce the app onto the marketing
    // host (the Call Assistant page sells plans) — old links land on Home.
    if (inNativeApp()) window.location.replace("/crm");
    else window.location.replace(marketingUrl(`/call-assistant${window.location.search}`));
  }, []);
  return null;
}

/** On the app host: Platform admin lives on the CRM portal (PortalRouter's /admin), so a typed
 *  constructhub.us/admin goes there instead of showing Not Found. */
function PortalAdminRedirect() {
  useEffect(() => {
    const target = portalUrl(`/admin${window.location.search}`);
    // Already on a portal host, portalUrl answers the bare path: never reload in a loop.
    if (/^https?:\/\//.test(target)) window.location.replace(target);
  }, []);
  return null;
}

function DashboardRouter() {
  return (
    <Suspense fallback={<PageLoading />}>
    <Switch>
      <Route path="/" component={HomePage} />
      <Route path="/search" component={SearchPage} />
      <Route path="/databases" component={DatabasesPage} />
      <Route path="/property" component={PropertyPage} />
      <Route path="/schedules" component={SchedulesPage} />
      <Route path="/history" component={HistoryPage} />
      <Route path="/permit-alerts" component={PermitAlertsPage} />
      <Route path="/photos" component={PhotosPage} />
      <Route path="/media-library" component={MediaLibraryPage} />
      <Route path="/gmb-monitor" component={GmbMonitorPage} />
      <Route path="/ranking-grid" component={RankingGridPage} />
      <Route path="/pricing" component={PricingPage} />
      {SHOW_COMPETITOR_INTEL && <Route path="/competitors" component={CompetitorsPage} />}
      <Route path="/agency" component={AgencyPage} />
      <Route path="/agency/clients" component={AgencyPage} />
      <Route path="/agency/team" component={AgencyPage} />
      <Route path="/agency/onboarding" component={AgencyPage} />
      <Route path="/agency/jobs" component={AgencyPage} />
      <Route path="/agency/settings" component={AgencyPage} />
      <Route path="/locations" component={LocationsPage} />
      <Route path="/google-profile" component={GoogleProfilePage} />
      <Route path="/invite/:code" component={InvitePage} />
      <Route path="/domains" component={DomainsPage} />
      <Route path="/mail-alerts" component={MailAlertsPage} />
      <Route path="/gbp-content" component={GbpContentPage} />
      <Route path="/gbp-photos" component={GbpContentPage} />
      <Route path="/listing-editor" component={ListingEditorPage} />
      <Route path="/listings"><Redirect to={"/directories" + window.location.search} /></Route>
      <Route path="/directories" component={DirectoriesPage} />
      <Route path="/social-media" component={SocialMediaPage} />
      <Route path="/social-media/calendar" component={SocialMediaPage} />
      <Route path="/social-media/compose" component={SocialMediaPage} />
      <Route path="/social-media/posts" component={SocialMediaPage} />
      <Route path="/social-media/logs" component={SocialMediaPage} />
      <Route path="/social-media/analytics" component={SocialMediaPage} />
      <Route path="/social-media/inbox" component={SocialMediaPage} />
      <Route path="/social-media/accounts" component={SocialMediaPage} />
      <Route path="/social-media/auto" component={SocialMediaPage} />
      <Route path="/social-media/guides" component={SocialMediaPage} />
      <Route path="/guides" component={GuidesPage} />
      <Route path="/tutorials" component={TutorialsPage} />
      <Route path="/cloudflare" component={CloudflarePage} />
      <Route path="/cloudflare/connections" component={CloudflarePage} />
      <Route path="/cloudflare/onboarding" component={CloudflarePage} />
      <Route path="/cloudflare/work-queue" component={CloudflarePage} />
      <Route path="/cloudflare/edge-audit" component={CloudflarePage} />
      <Route path="/cloudflare/guide" component={CloudflarePage} />
      <Route path="/search-console" component={SearchConsolePage} />
      <Route path="/search-console/connections" component={SearchConsolePage} />
      <Route path="/search-console/onboarding" component={SearchConsolePage} />
      <Route path="/search-console/work-queue" component={SearchConsolePage} />
      <Route path="/search-console/guide" component={SearchConsolePage} />
      <Route path="/site-scan" component={SiteScanPage} />
      <Route path="/site-scan/history" component={SiteScanPage} />
      <Route path="/seo" component={SeoDashboardPage} />
      <Route path="/seo/rank-tracker" component={SeoOverviewPage} />
      <Route path="/seo/explorer" component={SeoExplorerPage} />
      <Route path="/seo/audit" component={SeoAuditPage} />
      <Route path="/seo/alerts" component={SeoAlertsPage} />
      <Route path="/seo/mentions" component={SeoMentionsPage} />
      <Route path="/seo/usage" component={SeoUsagePage} />
      <Route path="/seo/reports" component={SeoReportsPage} />
      <Route path="/seo/ai" component={SeoAiPage} />
      <Route path="/seo/batch" component={SeoBatchPage} />
      <Route path="/seo/local-grid" component={SeoLocalGridPage} />
      <Route path="/seo/plan" component={SeoPlanPage} />
      <Route path="/seo/content" component={SeoContentPage} />
      <Route path="/seo/keywords" component={SeoKeywordsPage} />
      <Route path="/seo/backlinks" component={SeoBacklinksPage} />
      <Route path="/seo/competitors" component={SeoCompetitorsPage} />
      <Route path="/master-class" component={MasterClassPage} />
      <Route path="/reinstatement" component={ReinstatementPage} />
      <Route path="/reputation" component={ReputationPage} />
      <Route path="/reputation/report/:token" component={ReputationPage} />
      <Route path="/compliance" component={CompliancePage} />
      <Route path="/compliance/research/coverage" component={ResearchCoveragePage} />
      <Route path="/compliance/research" component={ResearchOrderPage} />
      <Route path="/compliance/research/orders/:id" component={ResearchOrderStatusPage} />
      {/* The Press Wire (owner, 2026-10-15): packages, the writer, each release's status, live link and report. */}
      <Route path="/press-releases" component={PressReleasesPage} />
      <Route path="/my-reputation" component={MyReputationPage} />
      <Route path="/google-business" component={GoogleBusinessPage} />
      <Route path="/google-ads" component={GoogleAdsPage} />
      <Route path="/google-ads/traffic" component={GoogleAdsPage} />
      <Route path="/google-ads/signals" component={GoogleAdsPage} />
      <Route path="/google-ads/tools" component={GoogleAdsPage} />
      <Route path="/google-ads/settings" component={GoogleAdsPage} />
      <Route path="/google-ads/script" component={GoogleAdsPage} />
      <Route path="/ads-manager" component={AdsManagerPage} />
      <Route path="/ads-manager/accounts" component={AdsManagerPage} />
      <Route path="/ads-manager/invitations" component={AdsManagerPage} />
      <Route path="/ads-manager/previews" component={AdsManagerPage} />
      <Route path="/ads-manager/queue" component={AdsManagerPage} />
      <Route path="/ads-manager/audit" component={AdsManagerPage} />
      <Route path="/ads-manager/landing-door" component={AdsManagerPage} />
      {/* Retired landing pages: the old URLs redirect to their /features page. */}
      <Route path="/google-ads-landing" component={GoogleAdsLanding} />
      <Route path="/permits-landing" component={PermitsLanding} />
      <Route path="/google-ads-guide" component={GoogleAdsGuidePage} />
      <Route path="/google-ads-guide/:section" component={GoogleAdsGuideSectionPage} />
      <Route path="/google-ad-fraud" component={GoogleAdFraudPage} />
      <Route path="/lsa-guide" component={LsaGuidePage} />
      <Route path="/lsa-leads" component={LsaLeadsPage} />
      <Route path="/ip-tracker" component={IpTrackerPage} />
      <Route path="/ip-tracker/visitors" component={IpTrackerPage} />
      <Route path="/ip-tracker/traffic" component={IpTrackerPage} />
      <Route path="/ip-tracker/pages" component={IpTrackerPage} />
      <Route path="/ip-tracker/geo" component={IpTrackerPage} />
      <Route path="/ip-tracker/platforms" component={IpTrackerPage} />
      <Route path="/crm-app" component={CrmGatewayPage} />
      {/* The Call Assistant's marketing page; signed in it keeps the sidebar (its "Call Assistant" entry lands here). */}
      <Route path="/call-assistant" component={CrmCallAssistantPage} />
      <Route path="/call-assistant/calls" component={CrmCallAssistantPage} />
      <Route path="/call-assistant/numbers" component={CrmCallAssistantPage} />
      <Route path="/call-assistant/studio" component={CrmCallAssistantPage} />
      <Route path="/call-assistant/simulator" component={CrmCallAssistantPage} />
      {/* Every feature's intro page (shared/feature-pages), inside the app frame when signed in. */}
      <Route path="/features" component={FeaturesCataloguePage} />
      {/* Google Ads landing doors: the same pages, reached only from an ad (server/ads-landing.ts). */}
      <Route path="/googleads-features" component={FeaturesCataloguePage} />
      <Route path="/googleads-crm" component={GetStartedPage} />
      {/* The CRM's paid-ad landing page (pages/get-started.tsx); /googleads-crm is its Google Ads door. */}
      <Route path="/get-started" component={GetStartedPage} />
      <Route path="/googleads-pricing" component={PricingPage} />
      <Route path="/features/:slug" component={FeaturePageRoute} />
      {/* Every done-for-you service's page (shared/dfy-pages), inside the app frame when signed in. */}
      <Route path="/done-for-you" component={DfyCataloguePage} />
      <Route path="/done-for-you/:slug" component={DfyPageRoute} />
      {/* Platform admin itself is a CRM-portal page: send a typed /admin there. */}
      <Route path="/admin" component={PortalAdminRedirect} />
      {/* Platform admins: every feature page, its status and links (the API answers 403 to anyone else). */}
      <Route path="/admin/feature-pages" component={AdminFeaturePagesPage} />
      {/* Platform admins: give an account a plan for 1–1000 days, extend or revoke it (the API answers 403 to anyone else). */}
      <Route path="/admin/access" component={AdminAccessPage} />
      {/* Platform admins: 24–48 h Code API tokens for agents and developers (the API answers 403 to anyone else). */}
      <Route path="/admin/code-api" component={AdminCodeApiPage} />
      {/* Platform admins: the issue desk — captured failures and Claude's reports (the API answers 403 to anyone else). */}
      <Route path="/admin/issues" component={AdminIssuesPage} />
      {/* Platform admins: the Reputation Desk — free-scan leads and restoration cases (the API answers 403 to anyone else). */}
      <Route path="/admin/reputation" component={AdminReputationPage} />
      <Route path="/admin/reputation/:id" component={AdminReputationPage} />
      {/* Platform admins: proposal templates and offers — send, e-sign, ACH/card payment (the API answers 403 to anyone else). */}
      <Route path="/admin/proposals" component={AdminProposalsPage} />
      <Route path="/admin/proposals/:id" component={AdminProposalsPage} />
      <Route path="/admin/backlinks" component={AdminBacklinksPage} />
      <Route path="/admin/partnerships" component={AdminPartnershipsPage} />
      <Route path="/admin/partnerships/pricing" component={AdminPartnerPricingPage} />
      {/* Platform admins: the Press Wire desk — releases, the pressrelease@ mailbox, setup (the API answers 403 to anyone else). */}
      <Route path="/admin/press" component={AdminPressPage} />
      <Route path="/admin/listings"><Redirect to={"/admin/directories" + window.location.search} /></Route>
      <Route path="/admin/directories" component={AdminDirectoriesPage} />
      <Route path="/admin/tickets" component={AdminTicketsPage} />
      <Route path="/admin/tickets/:id" component={AdminTicketsPage} />
      <Route path="/admin/referrals" component={AdminReferralsPage} />
      {/* Platform admins: connect the company YouTube channel for tutorial uploads (the API answers 403 to anyone else). */}
      <Route path="/admin/youtube" component={AdminYoutubePage} />
      <Route path="/admin/sales-agents" component={AdminSalesAgentsPage} />
      <Route path="/admin/sales-agents/leads" component={AdminSalesAgentsPage} />
      <Route path="/admin/sales-agents/leads/:id" component={AdminSalesAgentsPage} />
      <Route path="/admin/sales-agents/call-log" component={AdminSalesAgentsPage} />
      {/* Anyone, signed in or out: a report to the issue desk (POST /api/issues/report) and the reporter's own list. */}
      <Route path="/report-issue" component={ReportIssuePage} />
      <Route path="/vpn-shield" component={VpnShieldPage} />
      <Route path="/vpn-shield/flagged" component={VpnShieldPage} />
      <Route path="/vpn-shield/install" component={VpnShieldPage} />
      <Route path="/vpn-shield/settings" component={VpnShieldPage} />
      <Route path="/individual-pricing" component={IndividualPricingRedirect} />
      {SHOW_COMPETITOR_INTEL && <Route path="/competitors-landing" component={CompetitorsLanding} />}
      <Route path="/master-class-landing" component={MasterClassLanding} />
      {SHOW_GOOGLE_REVIEWS && <Route path="/google-reviews" component={GoogleReviewsPage} />}
      <Route path="/yelp" component={YelpPage} />
      {SHOW_GOOGLE_REVIEWS && <Route path="/google-reviews/reviews" component={GoogleReviewsPage} />}
      {SHOW_GOOGLE_REVIEWS && <Route path="/google-reviews/profiles" component={GoogleReviewsPage} />}
      {SHOW_GOOGLE_REVIEWS && <Route path="/google-reviews/settings" component={GoogleReviewsPage} />}
      {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token/unsubscribe" component={ReviewUnsubscribePage} />}
      {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token" component={ReviewFeedbackPage} />}
      <Route path="/contract/sign/:token" component={ContractSignPage} />
      <Route path="/crm-terms" component={CrmTermsPage} />
      <Route path="/crm-privacy" component={CrmPrivacyPage} />
      <Route path="/privacy" component={PrivacyPolicyPage} />
      <Route path="/data-deletion" component={DataDeletionPage} />
      <Route path="/terms" component={TermsOfUsePage} />
      <Route path="/support" component={SupportPage} />
      <Route path="/lsa-account-manager" component={LsaAccountManagerPage} />
      <Route path="/lsa-account-manager/accounts" component={LsaAccountManagerPage} />
      <Route path="/lsa-account-manager/invitations" component={LsaAccountManagerPage} />
      <Route path="/lsa-account-manager/audit" component={LsaAccountManagerPage} />
      {/* Deep links into Account settings (the shell's Billing / API keys / API usage sections) and the public API reference. */}
      <Route path="/settings/billing" component={SettingsBillingRedirect} />
      <Route path="/settings/api" component={SettingsApiRedirect} />
      <Route path="/developers" component={DevelopersPage} />
      <Route path="/settings" component={SettingsPage} />
      <Route path="/account/delete" component={AccountDeletePage} />
      <Route path="/auth" component={AuthPage} />
      <Route path="/crm-terms" component={CrmTermsPage} />
      <Route path="/crm-privacy" component={CrmPrivacyPage} />
      <Route path="/e/:token" component={PublicEstimatePage} />
      <Route path="/i/:token" component={PublicInvoicePage} />
      <Route path="/co/:token" component={PublicChangeOrderPage} />
      <Route path="/jc/:token" component={JobcamSharePage} />
      <Route path="/lead-form/:token" component={PublicLeadFormPage} />
      <Route path="/portal/:token" component={PublicPortalPage} />
      <Route component={NotFound} />
    </Switch>
    </Suspense>
  );
}

/**
 * The signed-out tool pages and the CRM legal pages have no masthead of their
 * own: the site's ribbon (Features ▾, Done-For-You ▾, Plans, Results, Coverage,
 * sign in) goes above them, as on every other public page (owner, 2026-10-02:
 * "make sure every page keeps the menu details in the ribbon"). Defined once at
 * module scope so a re-render never remounts the page. Left out on purpose: the
 * pages a contractor's own customer opens (/review/<token>, /contract/sign/<token>).
 */
function withRibbon(Page: ComponentType<any>): ComponentType<any> {
  function RibbonedPage(props: any) {
    const [location] = useLocation();
    return (
      <>
        <PublicPageHeader next={`${location}${window.location.search}`} />
        <Page {...props} />
      </>
    );
  }
  return RibbonedPage;
}

const Ribboned = {
  DatabasesPage: withRibbon(DatabasesPage),
  PropertyPage: withRibbon(PropertyPage),
  GoogleAdsPage: withRibbon(GoogleAdsPage),
  AdsManagerPage: withRibbon(AdsManagerPage),
  GoogleAdsGuideSectionPage: withRibbon(GoogleAdsGuideSectionPage),
  IpTrackerPage: withRibbon(IpTrackerPage),
  VpnShieldPage: withRibbon(VpnShieldPage),
  CrmTermsPage: withRibbon(CrmTermsPage),
  CrmPrivacyPage: withRibbon(CrmPrivacyPage),
  ReportIssuePage: withRibbon(ReportIssuePage),
};

function PublicRouter() {
  return (
    <Suspense fallback={<PageLoading />}>
    <Switch>
      <Route path="/" component={LandingPage} />
      <Route path="/auth" component={AuthPage} />
      <Route path="/signup" component={SignupRedirect} />
      <Route path="/register" component={SignupRedirect} />
      <Route path="/invite/:code" component={InvitePage} />
      <Route path="/databases" component={Ribboned.DatabasesPage} />
      <Route path="/property" component={Ribboned.PropertyPage} />
      {/* The Photo Optimizer's API needs an account with a plan (server/platform-access.ts): signed out, its landing page. */}
      <Route path="/photos">{() => <FeatureAdLanding slug="media" />}</Route>
      <Route path="/pricing" component={PricingPage} />
      {/* Signed-out visitors get the free public scan; the full tool needs an account. */}
      <Route path="/site-scan" component={FreeSiteScanPage} />
      <Route path="/master-class" component={MasterClassPage} />
      <Route path="/reinstatement" component={ReinstatementPage} />
      <Route path="/reputation" component={ReputationPage} />
      <Route path="/reputation/report/:token" component={ReputationPage} />
      <Route path="/compliance" component={CompliancePage} />
      <Route path="/compliance/research/coverage" component={ResearchCoveragePage} />
      <Route path="/compliance/research" component={ResearchOrderPage} />
      <Route path="/compliance/research/orders/:id" component={ResearchOrderStatusPage} />
      <Route path="/google-business" component={GoogleBusinessPage} />
      <Route path="/google-ads" component={Ribboned.GoogleAdsPage} />
      <Route path="/google-ads/traffic" component={Ribboned.GoogleAdsPage} />
      <Route path="/google-ads/signals" component={Ribboned.GoogleAdsPage} />
      <Route path="/google-ads/tools" component={Ribboned.GoogleAdsPage} />
      <Route path="/google-ads/settings" component={Ribboned.GoogleAdsPage} />
      <Route path="/google-ads/script" component={Ribboned.GoogleAdsPage} />
      <Route path="/ads-manager" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/accounts" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/invitations" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/previews" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/queue" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/audit" component={Ribboned.AdsManagerPage} />
      <Route path="/ads-manager/landing-door" component={Ribboned.AdsManagerPage} />
      <Route path="/google-ads-landing" component={GoogleAdsLanding} />
      <Route path="/google-ads-guide" component={GoogleAdsGuidePage} />
      <Route path="/google-ads-guide/:section" component={Ribboned.GoogleAdsGuideSectionPage} />
      <Route path="/google-ad-fraud" component={GoogleAdFraudPage} />
      <Route path="/lsa-guide" component={LsaGuidePage} />
      <Route path="/ip-tracker" component={Ribboned.IpTrackerPage} />
      <Route path="/ip-tracker/visitors" component={Ribboned.IpTrackerPage} />
      <Route path="/ip-tracker/traffic" component={Ribboned.IpTrackerPage} />
      <Route path="/ip-tracker/pages" component={Ribboned.IpTrackerPage} />
      <Route path="/ip-tracker/geo" component={Ribboned.IpTrackerPage} />
      <Route path="/ip-tracker/platforms" component={Ribboned.IpTrackerPage} />
      <Route path="/crm-app" component={CrmGatewayPage} />
      <Route path="/call-assistant" component={CallAssistantLandingPage} />
      <Route path={CALL_ASSISTANT_INTRO_PREVIEW_PATH}><Redirect to="/call-assistant" /></Route>
      <Route path="/features" component={FeaturesCataloguePage} />
      {/* Google Ads landing doors: the same pages, reached only from an ad (server/ads-landing.ts). */}
      <Route path="/googleads-features" component={FeaturesCataloguePage} />
      <Route path="/googleads-crm" component={GetStartedPage} />
      {/* The CRM's paid-ad landing page (pages/get-started.tsx); /googleads-crm is its Google Ads door. */}
      <Route path="/get-started" component={GetStartedPage} />
      <Route path="/googleads-pricing" component={PricingPage} />
      <Route path="/features/:slug" component={FeaturePageRoute} />
      <Route path="/done-for-you" component={DfyCataloguePage} />
      <Route path="/done-for-you/:slug" component={DfyPageRoute} />
      <Route path="/vpn-shield" component={Ribboned.VpnShieldPage} />
      <Route path="/vpn-shield/flagged" component={Ribboned.VpnShieldPage} />
      <Route path="/vpn-shield/install" component={Ribboned.VpnShieldPage} />
      <Route path="/vpn-shield/settings" component={Ribboned.VpnShieldPage} />
      <Route path="/individual-pricing" component={IndividualPricingRedirect} />
      <Route path="/developers" component={DevelopersPage} />
      <Route path="/permits-landing" component={PermitsLanding} />
      {SHOW_COMPETITOR_INTEL && <Route path="/competitors-landing" component={CompetitorsLanding} />}
      <Route path="/master-class-landing" component={MasterClassLanding} />
      {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token/unsubscribe" component={ReviewUnsubscribePage} />}
      {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token" component={ReviewFeedbackPage} />}
      <Route path="/contract/sign/:token" component={ContractSignPage} />
      <Route path="/crm-terms" component={Ribboned.CrmTermsPage} />
      <Route path="/crm-privacy" component={Ribboned.CrmPrivacyPage} />
      <Route path="/privacy" component={PrivacyPolicyPage} />
      <Route path="/data-deletion" component={DataDeletionPage} />
      <Route path="/terms" component={TermsOfUsePage} />
      <Route path="/support" component={SupportPage} />
      <Route path="/landing" component={LandingPage} />
      {/* A visitor who cannot sign in must still be able to say so: the report page works signed out (it asks for an email). */}
      <Route path="/report-issue">{() => <Suspense fallback={null}><Ribboned.ReportIssuePage /></Suspense>}</Route>
      {/* Signed-in tools send a signed-out visitor to sign in and back; any
          other unknown URL is an honest 404, never the landing page. */}
      <Route component={SignedOutFallback} />
    </Switch>
    </Suspense>
  );
}

/** Dashboard routes that need an account (everything else here is public). */
const SIGNED_IN_ONLY = [
  "/search", "/schedules", "/history", "/permit-alerts", "/media-library", "/gmb-monitor", "/ranking-grid",
  "/social-media", "/call-assistant", "/guides", "/tutorials", "/cloudflare", "/search-console", "/seo", "/lsa-leads", "/lsa-account-manager", "/settings", "/site-scan/history",
  "/listings", "/admin/listings", "/agency", "/locations", "/domains", "/mail-alerts", "/gbp-content", "/gbp-photos", "/listing-editor", "/directories", "/admin/directories", "/admin/feature-pages", "/admin/access", "/admin/code-api", "/admin/issues", "/admin/proposals", "/admin/reputation", "/my-reputation", "/admin/backlinks", "/admin/partnerships", "/admin/partnerships/pricing", "/admin/youtube", "/admin/sales-agents",
  ...(SHOW_COMPETITOR_INTEL ? ["/competitors"] : []),
  ...(SHOW_GOOGLE_REVIEWS ? ["/google-reviews"] : []),
];

function SignedOutFallback() {
  const [location, setLocation] = useLocation();
  // A tool's URL shows a potential client that tool's landing page and sign-up, not the sign-in form
  // (lib/signed-out-landing.ts). A flagged-off feature's page is a 404, so those keep going to sign in.
  const landing = signedOutLanding(location);
  const landingSlug = landing?.startsWith(`${FEATURES_PATH}/`) ? landing.slice(FEATURES_PATH.length + 1) : null;
  const landingPage = landingSlug ? featurePageBySlug(landingSlug) : undefined;
  const toLanding = landing && (!landingSlug || (landingPage && featureVisible(landingPage.flag))) ? landing : null;
  const needsAccount = !toLanding && SIGNED_IN_ONLY.some(p => location === p || location.startsWith(`${p}/`));
  useEffect(() => {
    if (toLanding) {
      setLocation(toLanding, { replace: true });
    } else if (needsAccount) {
      const next = `${location}${window.location.search}`;
      setLocation(`/auth?next=${encodeURIComponent(next)}`, { replace: true });
    }
  }, [needsAccount, location, setLocation]);
  if (location === "/admin") return <PortalAdminRedirect />;
  return toLanding || needsAccount ? null : <NotFound />;
}

/** Tab titles for the growth app; pages that set their own title are left alone. */
const DEFAULT_TITLE = "ConstructHUB — Nationwide Contractor Services";
const SELF_TITLED = ["/media-library", "/privacy", "/data-deletion", "/terms", "/support", "/crm-terms", "/crm-privacy", "/features", "/done-for-you", "/admin/feature-pages", "/admin/access", "/admin/code-api", "/admin/issues", "/admin/proposals", "/admin/youtube", "/admin/sales-agents", "/admin/sales-agents/leads", "/admin/sales-agents/call-log"];
/** Feature and service pages title themselves from their content (seo.title). */
const isSelfTitled = (location: string) =>
  SELF_TITLED.includes(location) || location.startsWith("/features/") || location.startsWith("/admin/proposals/") || location.startsWith("/proposal/") || location === "/reputation" || location.startsWith("/reputation/") || location.startsWith("/admin/reputation/") || location.startsWith("/admin/sales-agents/") || location.startsWith("/done-for-you/");

/** The sidebar's collapsed/expanded choice (ui/sidebar.tsx writes this cookie) survives a reload. */
function sidebarDefaultOpen(): boolean {
  return !/(?:^|;\s*)sidebar_state=false(?:;|$)/.test(document.cookie);
}

const sidebarStyle = {
  "--sidebar-width": "14.5rem",
  "--sidebar-width-icon": "3rem",
};

/** The portal (portal.constructhub.*) is the CRM only — no marketing routes. */
/**
 * The CRM is its own subscription (the org owner's). Without one the app shows
 * the CRM plans instead of the workspace — /api/crm/me says which. Joining a
 * team, the platform console and the legal pages stay reachable.
 */
// …and /crm/report-issue: a person locked out by the paywall can still tell us something is wrong.
const CRM_GATE_OPEN = [/^\/crm\/join/, /^\/crm\/admin/, /^\/admin/, /^\/auth/, /^\/crm-terms/, /^\/crm-privacy/, /^\/crm\/report-issue/];
/** The JobCam-only shell's pages (server/crm/jobcam-shell.ts lists the API side): JobCam, and the clients/projects shots are filed to. */
const JOBCAM_SHELL_OPEN = [/^\/crm\/jobcam/, /^\/crm\/projects\/[^/]+\/jobcam/, /^\/crm\/clients/, /^\/crm\/projects(\/|$)/];
function CrmPlanGate({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { data: me } = useQuery<any>({ queryKey: ["/api/crm/me"] });
  // Back from Stripe: the webhook may land a moment after the redirect.
  const justPaid = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("crm_success");
  useEffect(() => {
    if (!justPaid || me?.crm?.active) return;
    const timer = window.setInterval(() => { void queryClient.invalidateQueries({ queryKey: ["/api/crm/me"] }); }, 2500);
    return () => window.clearInterval(timer);
  }, [justPaid, me?.crm?.active]);
  if (!me?.crm || CRM_GATE_OPEN.some((re) => re.test(location))) return <>{children}</>;
  // JobCam bought à la carte with no CRM plan (owner, 2026-10-10): JobCam and the clients/projects it files to
  // are open; home lands on JobCam; every other CRM page shows the CRM plans (server/crm/jobcam-shell.ts).
  if (me.crm.active && me.crm.jobcamOnly) {
    if (location === "/" || location === "/crm") return <Redirect to="/crm/jobcam" />;
    if (JOBCAM_SHELL_OPEN.some((re) => re.test(location))) return <>{children}</>;
    return (
      <div data-testid="page-crm-jobcam-only">
        <p className="mx-auto max-w-2xl px-4 pt-10 text-center text-sm text-muted-foreground" data-testid="text-crm-jobcam-only">
          Your account has JobCam on its own. The rest of the CRM — estimates, invoices, scheduling, payments and texting — needs a CRM plan.
        </p>
        <CrmPaywall isOwner={!!me.crm.isOwner} orgName={me.org?.name} />
      </div>
    );
  }
  if (me.crm.active) return <>{children}</>;
  if (justPaid) return <div className="p-10 text-center text-muted-foreground" data-testid="text-crm-activating">Activating your CRM plan…</div>;
  return <CrmPaywall isOwner={!!me.crm.isOwner} orgName={me.org?.name} />;
}

function PortalRouter() {
  return (
    <Suspense fallback={<PageLoading />}>
    {/* A page the seat's permissions don't cover shows "ask your admin" (shared/crm-access.ts). */}
    <CrmAccessGate>
    {/* "How was the deposit / final payment received?" — due prompts pop up on any CRM page (payment-reconcile.ts). */}
    <ReconcilePrompts />
    <Switch>
      <Route path="/" component={CrmHomePage} />
      <Route path="/crm" component={CrmHomePage} />
      <Route path="/crm/home" component={CrmHomePage} />
      <Route path="/crm/clients" component={CrmClientsPage} />
      <Route path="/crm/clients/:id" component={CrmClientPage} />
      <Route path="/crm/leads" component={CrmLeadsPage} />
      <Route path="/crm/schedule" component={CrmSchedulePage} />
      <Route path="/crm/inbox" component={CrmInboxPage} />
      {/* The Call Assistant lives on the platform, not in the CRM (owner, 2026-10-02): old CRM links and
          notifications land on constructhub.us/call-assistant with their ?tab=/&call= intact. */}
      <Route path="/crm/call-assistant" component={CallAssistantMovedRedirect} />
      <Route path="/call-assistant" component={CallAssistantMovedRedirect} />
      <Route path="/crm/pipeline" component={CrmPipelinePage} />
      <Route path="/crm/estimates/new" component={CrmEstimateNewPage} />
      <Route path="/crm/estimates/:id" component={CrmEstimateDetailPage} />
      <Route path="/crm/estimates" component={CrmEstimatesPage} />
      <Route path="/crm/invoices" component={CrmInvoicesPage} />
      <Route path="/crm/pricebook" component={CrmPriceBookPage} />
      <Route path="/crm/projects/:id" component={CrmProjectPage} />
      <Route path="/crm/projects/:id/jobcam" component={JobcamProjectPage} />
      <Route path="/crm/jobcam" component={JobcamRecentPage} />
      <Route path="/crm/payments" component={CrmPaymentsPage} />
      <Route path="/crm/team" component={CrmTeamPage} />
      <Route path="/crm/settings" component={CrmSettingsPage} />
      <Route path="/account/delete" component={AccountDeletePage} />
      <Route path="/crm/integrations" component={CrmIntegrationsPage} />
      <Route path="/crm/reports" component={CrmReportsPage} />
      <Route path="/crm/photos" component={CrmPhotosPage} />
      <Route path="/crm/migrate" component={CrmMigratePage} />
      <Route path="/crm/admin" component={CrmAdminPage} />
      {/* Platform-wide console at the short URL too — every user and org
          across the platform; the page 403s anyone but platform admins. */}
      <Route path="/admin" component={CrmAdminPage} />
      <Route path="/crm/join" component={CrmJoinPage} />
      <Route path="/crm/report-issue" component={CrmReportIssuePage} />
      <Route path="/crm-terms" component={CrmTermsPage} />
      <Route path="/crm-privacy" component={CrmPrivacyPage} />
      {/* /auth must exist on the SIGNED-IN portal too: a beta-invite link
          (/auth?beta=…) opened in a signed-in browser previously fell through
          to the home fallback — dumping the owner into their own workspace and
          looking like the invite "shared" it. AuthPage shows the sign-out /
          continue choice card in that state. */}
      <Route path="/auth" component={AuthPage} />
      <Route path="/e/:token" component={PublicEstimatePage} />
      <Route path="/i/:token" component={PublicInvoicePage} />
      <Route path="/co/:token" component={PublicChangeOrderPage} />
      <Route path="/jc/:token" component={JobcamSharePage} />
      <Route path="/lead-form/:token" component={PublicLeadFormPage} />
      <Route path="/portal/:token" component={PublicPortalPage} />
      {/* Unknown portal route -> home, which always offers the next action. */}
      <Route component={CrmHomePage} />
    </Switch>
    </CrmAccessGate>
    </Suspense>
  );
}

/** Signed-out portal visitors get the login screen, not the marketing landing page. */
function PortalPublicRouter() {
  return (
    <Suspense fallback={<PageLoading />}>
    <Switch>
      {/* Client-facing links are token-authorised and must never demand a login. */}
      <Route path="/crm-terms" component={CrmTermsPage} />
      <Route path="/crm-privacy" component={CrmPrivacyPage} />
      <Route path="/e/:token" component={PublicEstimatePage} />
      <Route path="/i/:token" component={PublicInvoicePage} />
      <Route path="/co/:token" component={PublicChangeOrderPage} />
      <Route path="/jc/:token" component={JobcamSharePage} />
      <Route path="/lead-form/:token" component={PublicLeadFormPage} />
      <Route path="/portal/:token" component={PublicPortalPage} />
      <Route path="/crm/join" component={CrmJoinPage} />
      <Route path="/auth" component={AuthPage} />
      <Route component={AuthPage} />
    </Switch>
    </Suspense>
  );
}

/**
 * The homeowner client portal (client.constructhub.*) is its own product face:
 * no marketing routes, no CRM chrome, no platform login. Token-authorised
 * document pages render here too — they are the approve/pay surfaces the
 * dashboard links out to.
 */
function ClientRouter() {
  return (
    // Never a blank page while the portal's chunk loads (a null fallback is
    // what a slow first load of "See what the client sees" looked like).
    <Suspense fallback={<div className="flex justify-center p-20" data-testid="client-portal-loading"><div className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full" /></div>}>
    <Switch>
      <Route path="/" component={ClientPortalPage} />
      <Route path="/crm-terms" component={CrmTermsPage} />
      <Route path="/crm-privacy" component={CrmPrivacyPage} />
      <Route path="/e/:token" component={PublicEstimatePage} />
      <Route path="/i/:token" component={PublicInvoicePage} />
      <Route path="/co/:token" component={PublicChangeOrderPage} />
      <Route path="/jc/:token" component={JobcamSharePage} />
      <Route path="/lead-form/:token" component={PublicLeadFormPage} />
      <Route path="/portal/:token" component={PublicPortalPage} />
      <Route component={ClientPortalPage} />
    </Switch>
    </Suspense>
  );
}

function AppContent() {
  const { data: user, isLoading } = useQuery<any>({
    queryKey: ["/api/auth/me"],
  });
  const [location] = useLocation();

  const portal = isPortal();
  const clientPortal = isClientPortal();
  // ConstructHUB Social's host is its own product: it sets its own titles and head (social-site/app.tsx).
  const socialSite = !portal && !clientPortal && isSocialSite();

  // The CRM is its own product — its own tab title, never the marketing one; each CRM page names itself
  // ("Clients · ConstructHub CRM", lib/page-titles.ts).
  useEffect(() => {
    if (clientPortal) document.title = "Client Portal";
    else if (portal) document.title = crmPageTitle(location);
  }, [portal, clientPortal, location]);

  // …and its own brand theme (orange primary, purple/blue accent — see
  // `.crm-theme` in index.css). Set on <html>, not the shell div, because
  // Radix dialogs/sheets/menus portal out to <body> and would escape a
  // shell-scoped class. The marketing site never gets it.
  useEffect(() => {
    const on = portal || clientPortal;
    document.documentElement.classList.toggle("crm-theme", on);
    return () => document.documentElement.classList.remove("crm-theme");
  }, [portal, clientPortal]);

  // The platform's signed-in pages wear the one brand too (`.app-theme`: orange, Plus Jakarta Sans, warm page).
  const appTheme = !!user && !portal && !clientPortal;
  useEffect(() => {
    document.documentElement.classList.toggle("app-theme", appTheme);
    return () => document.documentElement.classList.remove("app-theme");
  }, [appTheme]);

  // Each growth-app page gets its own tab title (runs after the page's own
  // effects, so self-titled pages are skipped rather than overwritten).
  useEffect(() => {
    if (portal || clientPortal || socialSite || isSelfTitled(location)) return;
    // A marketing or public app page's title is the one the server wrote into its HTML (shared/route-meta.ts).
    const meta = pageMetaFor(location);
    if (meta) { document.title = meta.title; return; }
    // Every app route has its own title, "<Page> · <Tool> · ConstructHUB" (lib/page-titles.ts; server/page-titles.test.ts).
    document.title = appPageTitle(location) ?? DEFAULT_TITLE;
  }, [location, portal, clientPortal, socialSite]);

  // Canonical link, Open Graph / Twitter tags and JSON-LD follow the page (lib/seo-head.ts); never on the portals.
  useSeoHead(location, !portal && !clientPortal && !socialSite);

  if (location === "/free-site-scan") return <FreeSiteScanPage />;
  // Reputation restoration and its free scan / report (pages/reputation.tsx): full-bleed for everyone.
  if (location === "/reputation" || location.startsWith("/reputation/report/")) return <ReputationPage />;
  if (location.startsWith("/site-scan/report/")) return <SharedSiteScanPage />;

  // The client portal never touches the platform session: a homeowner has no
  // ConstructHUB account. Handle it before the /api/auth/me gate entirely.
  // Client-facing token pages stay full-bleed on this host too.
  if (clientPortal) {
    if (location === "/crm-terms") return <CrmTermsPage />;
    if (location === "/crm-privacy") return <CrmPrivacyPage />;
    if (location.startsWith("/e/")) return <PublicEstimatePage />;
    if (location.startsWith("/i/")) return <PublicInvoicePage />;
    if (location.startsWith("/co/")) return <PublicChangeOrderPage />;
    if (location.startsWith("/jc/")) return <JobcamSharePage />;
    if (location.startsWith("/lead-form/")) return <PublicLeadFormPage />;
    if (location.startsWith("/portal/")) return <PublicPortalPage />;
    return <ClientRouter />;
  }


  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  // ConstructHUB Social's host shows nothing but that product: its public pages signed out, the Social suite signed in.
  if (socialSite) return <Suspense fallback={null}><SocialSiteApp user={user} /></Suspense>;

  const showAdsChat = location.startsWith("/google-ads") || location.startsWith("/google-ad-fraud");

  // The iPhone apps sell nothing (owner, 2026-10-04 — App Store 3.1.3(f)): no marketing or sales page inside them.
  // Signed out, the app is the sign-in screen (plus the legal pages and the links customers open from email);
  // signed in, the sales pages go back to Home.
  if (inNativeApp() && !portal) {
    const open = ["/auth", "/reset-password", "/verify", "/privacy", "/data-deletion", "/terms", "/support", "/report-issue", "/crm-privacy", "/crm-terms", "/invite/", "/e/", "/i/", "/co/", "/portal/", "/lead-form/", "/proposal/", "/review/"]
      .some((p) => location === p || location.startsWith(p.endsWith("/") ? p : `${p}`));
    if (!user && !open) return <Redirect to="/auth" />;
    if (user && APP_SALES_PATHS.some((p) => location === p || location.startsWith(`${p}/`))) return <Redirect to="/" />;
  }

  // Links a contractor's customer opens (estimate, invoice, change order, job photos, lead form, client portal)
  // render full-bleed on any host, signed in or not (2026-10-14 crawl: signed out on constructhub.us they 404'd).
  if (location.startsWith("/e/")) return <PublicEstimatePage />;
  if (location.startsWith("/i/")) return <PublicInvoicePage />;
  if (location.startsWith("/co/")) return <PublicChangeOrderPage />;
  if (location.startsWith("/jc/")) return <JobcamSharePage />;
  if (location.startsWith("/lead-form/")) return <PublicLeadFormPage />;
  if (location.startsWith("/portal/")) return <PublicPortalPage />;
  // A proposal a platform admin sent (pages/public-proposal.tsx): the recipient reviews, signs and pays.
  if (location.startsWith("/proposal/")) return <PublicProposalPage />;

  if (!user) {
    // On the portal, an anonymous visitor gets the sign-in screen. Never the
    // marketing site — the two are deliberately separate products.
    if (portal) return <PortalPublicRouter />;
    return (
      <>
        <PublicRouter />
        {/* Gabe, the corner assistant (Hub widget): preset questions only for signed-out visitors (marketing pages).
            Not on the ad landing page, which keeps one job: start the trial. */}
        {location !== "/get-started" && location !== "/googleads-crm" && <HubWidget surface="marketing" signedIn={false} />}
      </>
    );
  }

  // The portal has its own app frame: a branded sidebar, a slim top bar with
  // just the collapse trigger and the current section — no marketing chrome.
  if (portal) {
    // Platform Admin is CROSS-ORG — it must never wear a workspace's chrome
    // (an org sidebar around platform-wide data reads as that org's data).
    // It gets its own full-bleed shell at /admin; /crm/admin lands here too.
    if (location === "/admin" || location === "/crm/admin") {
      return (
        <div className="min-h-screen bg-muted/30 flex flex-col">
          <header className="box-content h-12 px-4 pt-[env(safe-area-inset-top)] flex items-center justify-between bg-sidebar text-sidebar-foreground border-b border-sidebar-border sticky top-0 z-50">
            <div className="flex items-center gap-2.5">
              <CrmLogo height={20} />
              <span className="text-[11px] font-semibold uppercase tracking-widest rounded bg-sidebar-primary text-sidebar-primary-foreground px-1.5 py-0.5">
                Platform Admin
              </span>
            </div>
            {/* The admin page's one way out is its navigation landmark (it has no sidebar or ribbon). */}
            <nav aria-label="Platform admin" className="flex">
              <Link href="/crm" className="text-xs text-sidebar-foreground/70 hover:text-sidebar-foreground"
                data-testid="link-admin-back-to-workspace">
                ← Back to my workspace
              </Link>
            </nav>
          </header>
          <main className="flex-1 overflow-auto">
            <CrmAdminPage />
          </main>
        </div>
      );
    }

    // Client-facing documents render full-bleed even on the portal host — the
    // homeowner gets a clean page, not the contractor's app frame.
    if (location === "/crm-terms") return <CrmTermsPage />;
    if (location === "/crm-privacy") return <CrmPrivacyPage />;
    // A beta-invite link (/auth?beta=…) opened while signed in renders the
    // full-bleed choice card — never silently the signed-in workspace.
    if (location.startsWith("/auth")) return <AuthPage />;
    if (location.startsWith("/e/")) return <PublicEstimatePage />;
    if (location.startsWith("/i/")) return <PublicInvoicePage />;
    if (location.startsWith("/co/")) return <PublicChangeOrderPage />;
    if (location.startsWith("/jc/")) return <JobcamSharePage />;
    if (location.startsWith("/lead-form/")) return <PublicLeadFormPage />;
    if (location.startsWith("/portal/")) return <PublicPortalPage />;
    // The JobCam camera is a full-screen surface — no sidebar, no ribbon.
    if (location.startsWith("/crm/jobcam/capture")) return <Suspense fallback={null}><JobcamCapturePage /></Suspense>;
    const section =
      location.startsWith("/crm/clients") ? "Clients" :
      location.startsWith("/crm/leads") ? "Leads" :
      location.startsWith("/crm/schedule") ? "Schedule" :
      location.startsWith("/crm/inbox") ? "Messages" :
      location.startsWith("/crm/call-assistant") ? "Call Assistant" :
      location.startsWith("/crm/jobcam") || /^\/crm\/projects\/[^/]+\/jobcam/.test(location) ? "JobCam" :
      location.startsWith("/crm/pipeline") || location.startsWith("/crm/projects") ? "Pipeline" :
      location.startsWith("/crm/pricebook") ? "Price book" :
      location.startsWith("/crm/estimates") ? "Estimates" :
      location.startsWith("/crm/invoices") ? "Invoices" :
      location.startsWith("/crm/migrate") ? "Import" :
      location.startsWith("/crm/payments") ? "Payments" :
      location.startsWith("/crm/team") ? "Team & Company" :
      location.startsWith("/crm/settings") ? "Settings" :
      location.startsWith("/crm/integrations") ? "Integrations" :
      location.startsWith("/crm/reports") ? "Reports" :
      location.startsWith("/crm/admin") ? "Platform Admin" :
      location.startsWith("/crm/report-issue") ? "Report an issue" :
      location.startsWith("/crm/join") ? "Join the team" : "Home";
    // Help and "Report an issue" under every CRM page (they sell nothing, so the iPhone app keeps them too).
    const crmFooter = (
      <footer className="flex flex-wrap items-center justify-center gap-x-2 gap-y-2 border-t border-border/30 px-4 py-4 text-xs text-muted-foreground" data-testid="footer-crm">
        <SocialLinks tone="app" className="basis-full" testId="social-crm-footer" />
        {/* The CRM host's session is not the marketing host's: /tutorials there would ask a CRM user to sign in again
            (live audit 2026-10-15), so Help opens the public CRM page; the sidebar keeps its Tutorials link. */}
        <a href={marketingUrl("/features/crm")} className="hover:text-foreground transition-colors" data-testid="link-crm-footer-help">Help</a>
        <span className="mx-2 text-border">&middot;</span>
        <Link href={reportIssueHref("/crm/report-issue")} className="hover:text-foreground transition-colors" data-testid="link-crm-footer-report-issue">Report an issue</Link>
      </footer>
    );
    // A computer or tablet gets the full-screen tool frame (owner, 2026-10-12: "the same format for all other pages
    // like … JobCam"); phones and the iPhone app keep the sidebar sheet + bottom ribbon below.
    const crmTool = (
      <>
        <CrmToolLayout footer={crmFooter}><CrmPlanGate><PortalRouter /></CrmPlanGate></CrmToolLayout>
        <HubWidget surface="portal" signedIn />
      </>
    );
    return (
      <CrmFrame tool={inNativeApp() ? null : crmTool}>
      <SidebarProvider style={sidebarStyle as React.CSSProperties} defaultOpen={sidebarDefaultOpen()}>
        <div className="flex h-screen w-full">
          <CrmSidebar />
          <div className="flex flex-col flex-1 min-w-0">
            <header className="box-content flex items-center gap-3 px-4 h-12 pt-[env(safe-area-inset-top)] border-b border-border/40 bg-background/80 backdrop-blur sticky top-0 z-50">
              <SidebarTrigger data-testid="button-sidebar-toggle" />
              <span className="text-sm text-muted-foreground" data-testid="text-crm-section">{section}</span>
              <div className="ml-auto flex items-center">
                <CrmNotificationsBell />
              </div>
            </header>
            {/* Bottom padding keeps content clear of the mobile ribbon; desktop is unchanged. */}
            <main className="flex-1 overflow-auto pb-[calc(88px+env(safe-area-inset-bottom))] md:pb-0">
              <CrmPlanGate><PortalRouter /></CrmPlanGate>
              {crmFooter}
            </main>
          </div>
          <CrmRibbon />
          <HubWidget surface="portal" signedIn />
        </div>
      </SidebarProvider>
      </CrmFrame>
    );
  }

  // Full-bleed like the portal's /auth above: a new Google account's one-time "Finish setting up"
  // (/auth?mode=finish, owner 2026-10-21) must not sit inside the dashboard frame it hasn't reached yet.
  if (location.startsWith("/auth")) return <AuthPage />;

  if (location === "/landing") {
    return (
      <>
        <LandingPage />
        <HubWidget surface="marketing" signedIn />
      </>
    );
  }

  // The Call Assistant's intro page as the public sees it (signed in, /call-assistant is its dashboard): the
  // admins' landing-page icon opens it here (components/admin-landing-link.tsx).
  if (location === CALL_ASSISTANT_INTRO_PREVIEW_PATH) {
    return (
      <>
        <CallAssistantLandingPage />
        <HubWidget surface="marketing" signedIn />
      </>
    );
  }

  if (location.startsWith("/contract/sign/")) {
    // Rendered through a Route so the page's useParams() gets :token (a bare
    // <ContractSignPage /> outside any Route saw {} and showed "Not Found").
    return <Route path="/contract/sign/:token" component={ContractSignPage} />;
  }

  // The review request a customer opens from email is a client-facing page:
  // it renders full-bleed, never inside the signed-in app shell (which would
  // drop the owner onto their dashboard instead of serving /review/<token>).
  if (location.startsWith("/review/")) {
    return (
      <Switch>
        {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token/unsubscribe" component={ReviewUnsubscribePage} />}
        {SHOW_GOOGLE_REVIEWS && <Route path="/review/:token" component={ReviewFeedbackPage} />}
      </Switch>
    );
  }

  // Client-facing pages render full-bleed on any host — no app chrome.
  if (location === "/crm-terms") return <CrmTermsPage />;
  if (location === "/crm-privacy") return <CrmPrivacyPage />;

  // No plan yet (not even a trial): Pricing and the feature landing pages only (components/platform-plan-gate.tsx).
  return (
    <PlatformPlanGate location={location} gated={<><PublicRouter /><HubWidget surface="marketing" signedIn /></>}>
      <PlatformShell location={location} showAdsChat={showAdsChat} />
    </PlatformPlanGate>
  );
}

/** The signed-in growth platform: sidebar, header, tool shells, footer. */
function PlatformShell({ location, showAdsChat }: { location: string; showAdsChat: boolean }) {
  // The app's own controls (top right) and the footer: the same in the normal layout and in a tool shell.
  const controls = (
    <>
              <RecentAuthModal /><AdminLandingLink location={location} /><NotificationBell />
              <Link href="/settings" data-testid="link-header-settings" aria-label="Settings"
                className="inline-flex items-center justify-center rounded-md h-10 w-10 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors">
                <Settings className="h-4 w-4" />
              </Link>
              {/* The iPhone apps sell nothing (owner, 2026-10-04 — App Store 3.1.3(f)): no cart there. */}
              {!inNativeApp() && <CartSheet />}
              <ThemeToggle />
    </>
  );
  const footer = (
    <>
            {/* Phones: room below the line for the fixed Gabe launcher (56 px at bottom-4). */}
            <footer className="flex flex-wrap items-center justify-center gap-x-2 gap-y-2 border-t border-border/30 pt-4 pb-20 md:pb-4 px-4 text-xs text-muted-foreground" data-testid="footer-dashboard">
              <SocialLinks tone="app" className="basis-full" testId="social-dashboard-footer" />
              <Link href="/tutorials" className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-help">Help</Link>
              <span className="mx-2 text-border">&middot;</span>
              <Link href={reportIssueHref()} className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-report-issue">Report an issue</Link>
              <span className="mx-2 text-border">&middot;</span>
              <a href="mailto:support@constructhub.us" className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-email">support@constructhub.us</a>
              <span className="mx-2 text-border">&middot;</span>
              <a href="/terms" className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-terms">Terms</a>
              <span className="mx-2 text-border">&middot;</span>
              <a href="/privacy" className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-privacy">Privacy</a>
              <span className="mx-2 text-border">&middot;</span>
              <a href="/data-deletion" className="hover:text-foreground transition-colors" data-testid="link-dashboard-footer-data-deletion">Data deletion</a>
              <span className="mx-2 text-border">&middot;</span>
              <span>{copyrightNotice()}</span>
            </footer>
    </>
  );
  // Inside SEO the app sidebar is not shown: the SEO tool shell carries the navigation, and its "All tools" button is
  // the way back to everything else (owner, 2026-10-09). On phones the sidebar stays as the sheet the tab bar's Menu opens.
  // Every other full-screen tool the same way (components/tool/product-shell.tsx; owner, 2026-10-12: "the sidebar
  // with all features should vanish", then "the same format for all other pages").
  const shelled = shelledToolFor(location);
  if (shelled) {
    return (
      <SidebarProvider style={sidebarStyle as React.CSSProperties} defaultOpen={sidebarDefaultOpen()}>
        <AppSidebar sheet />
        <ProductToolLayout config={shelled} actions={controls} banner={<PaymentNeededBanner />} footer={footer}>
          <ToolRouteGate location={location}><DashboardRouter /></ToolRouteGate>
        </ProductToolLayout>
        <AppTabBar />
        {/* The Google Ads pages keep their own consultant chat; everywhere else Gabe helps. */}
        {showAdsChat ? <AdsConsultantChat /> : <HubWidget surface="growth" signedIn />}
      </SidebarProvider>
    );
  }
  if (location === "/seo" || location.startsWith("/seo/")) {
    return (
      <SidebarProvider style={sidebarStyle as React.CSSProperties} defaultOpen={sidebarDefaultOpen()}>
        <AppSidebar sheet />
        <SeoToolLayout actions={controls} banner={<PaymentNeededBanner />} footer={footer}>
          <ToolRouteGate location={location}><DashboardRouter /></ToolRouteGate>
        </SeoToolLayout>
        <AppTabBar />
        <HubWidget surface="growth" signedIn />
      </SidebarProvider>
    );
  }

  return (
    <SidebarProvider style={sidebarStyle as React.CSSProperties} defaultOpen={sidebarDefaultOpen()}>
      <div className="flex h-screen w-full">
        <AppSidebar />
        {/* The Google-style surface for every signed-in platform page (client/src/styles/google.css): Google's font,
            hairlines and pill shapes with the brand orange as the accent; the Google Business pages nest a
            <GoogleSurface> for Google's blue. The sidebar and tab bar keep their own look. */}
        <div className="g-surface flex flex-col flex-1 min-w-0">
          <header className="box-content flex items-center justify-between gap-2 px-4 h-14 pt-[env(safe-area-inset-top)] shrink-0 border-b border-border/40 bg-background sticky top-0 z-50">
            <SidebarTrigger data-testid="button-sidebar-toggle" />
            <div className="flex items-center gap-1.5">
              {controls}
            </div>
          </header>
          <PaymentNeededBanner />
          {/* Phones: bottom padding keeps content clear of the tab bar (AppTabBar); desktop is unchanged. */}
          <main className="flex-1 min-h-0 overflow-auto flex flex-col pb-[calc(60px+env(safe-area-inset-bottom))] md:pb-0">
            <div className="flex-1">
              {/* A tool the account lacks renders its landing page here instead (components/tool-route-gate.tsx). */}
              <ToolRouteGate location={location}><DashboardRouter /></ToolRouteGate>
            </div>
            {footer}
          </main>
        </div>
      </div>
      <AppTabBar />
      {/* The Google Ads pages keep their own consultant chat; everywhere else Gabe helps. */}
      {showAdsChat ? <AdsConsultantChat /> : <HubWidget surface="growth" signedIn />}
    </SidebarProvider>
  );
}

/** Marketing and sales pages: never inside the iPhone apps (they sell nothing). */
const APP_SALES_PATHS = ["/pricing", "/get-started", "/googleads-features", "/googleads-crm", "/googleads-pricing", "/individual-pricing", "/features", "/done-for-you", "/landing", "/master-class", "/reinstatement", "/compliance/research", "/contract", "/call-assistant-pricing", "/call-assistant/intro", "/crm-app", "/google-ads-guide"];

function App() {
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <CartProvider>
          <TooltipProvider>
            <CookieConsent />
            {/* The lazily loaded pages outside a router (a document link, the client portal) wait here. */}
            <Suspense fallback={null}>
              <AppContent />
            </Suspense>
            <Toaster />
            {/* The one confirmation dialog — see confirmAction(). */}
            <ConfirmHost />
            {/* Buy buttons while Stripe checkout is paused — see openCheckoutPausedForm(). */}
            <CheckoutPausedHost />
          </TooltipProvider>
        </CartProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

export default App;

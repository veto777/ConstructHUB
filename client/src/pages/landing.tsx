/**
 * The marketing landing page — "editorial warmth" direction.
 *
 * Reads like a friendly local business guide, not a software template: warm
 * paper background, navy ink, one orange, Fraunces for display type and Plus
 * Jakarta Sans for everything else (both scoped by the `mkt-editorial` class,
 * see client/src/index.css — the CRM keeps Inter). The standing gator is the
 * cover star of the hero, standing on a tape-measure rule, with a short
 * welcome in a speech bubble.
 *
 * Every heading, paragraph, number, link, href and data-testid from the
 * previous version survives; e2e specs depend on the testids.
 */
import { useRef, useEffect, useLayoutEffect, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { CHLogo } from "@/components/ch-logo";
import {
  ArrowRight, Search, Camera, Users,
  MapPin, CheckCircle2,
  Eye, Globe, GraduationCap,
  Grid3X3, ShieldAlert, Crosshair, Briefcase,
  Megaphone, Package, Phone, CirclePlay,
} from "lucide-react";
import { SHOW_COMPETITOR_INTEL } from "@/lib/features";
import { GROWTH_TOOLS } from "@/lib/growth-tools";
import { BRAND_NAME, BUSINESS_ADDRESS, copyrightNotice, formatCount, usePermitDirectoryCounts } from "@/lib/marketing";
import { SiteNavBar } from "@/components/site-nav";
import { PLANS, PLAN_KEYS, ANNUAL_MONTHS, TRIAL_DAYS } from "@shared/plans";
import { AGENCY_ONLY_MODULES, SALES_HREF, SALES_REP_LABEL, TRIAL_LABEL, formatUsd, joinNames } from "@shared/plan-copy";
import { CALL_ASSISTANT_PATH, CallAssistantSection } from "@/components/call-assistant-marketing";
import { callAssistantPricing } from "@shared/plan-copy";
import { FEATURES_PATH, featureIntroPath } from "@shared/feature-pages";
import { FooterGuides } from "@/components/public-page-chrome";
import { SocialLinks } from "@/components/social-links";
import { DFY_PATH, dfyPageByKey, dfyPagePath } from "@shared/dfy-pages";
import { helpVideoFor } from "@shared/help/videos";
import brandFilmEntry from "@shared/help/entries/start-here/brand-what-is-constructhub";
import { IntroVideoFrame } from "@/components/feature-landing/intro-video";

/**
 * The overview film on the home page (owner, 2026-10-11: "We also need one for constructhub on the
 * main landing page"): the "What is ConstructHUB?" entry of the help registry, whose video exists
 * only through its uploaded manifest (shared/help/videos/brand-what-is-constructhub.json). Without
 * the manifest the band below falls back to its text-and-buttons form.
 *
 * Read from that one entry file and the manifest (helpVideoFor, the registry's own `video` builder) — never
 * through the registry: it is ~120 KB gzipped, and every Meta-ad visit lands here
 * (server/help-registry.test.ts holds this page to it).
 */
const BRAND_FILM = { title: brandFilmEntry.title, video: helpVideoFor(brandFilmEntry.key) };


/** Button recipes — anchors styled as buttons (no <button> nested in <a>). */
const BTN = "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mkt-orange focus-visible:ring-offset-2 focus-visible:ring-offset-mkt-paper";
const BTN_PRIMARY = `${BTN} bg-mkt-orange text-white hover:bg-mkt-orange-hover`;
const BTN_OUTLINE = `${BTN} border-2 border-mkt-ink text-mkt-ink hover:bg-mkt-ink hover:text-mkt-paper`;
/** On a navy band. */
const BTN_OUTLINE_ON_NAVY = `${BTN} border-2 border-mkt-navy-ink text-mkt-navy-ink hover:bg-mkt-navy-ink hover:text-mkt-navy`;
const BTN_LG = "h-12 px-6 text-base";

const WELCOME_LINE = "Welcome in — let's build your business.";

/** The hero gator: 335x512 for 1x screens, 671x1024 for 2x. `sizes` tracks the
 *  width he renders at per breakpoint (see the hero), so 2x screens pick the 1024 file. */
const HERO_GATOR = "/mascot/gator-standing-512.v1.webp";
const HERO_GATOR_2X = "/mascot/gator-standing-1024.v1.webp";
const HERO_GATOR_SIZES = "(min-width: 1024px) 328px, (min-width: 768px) 270px, (min-width: 640px) 170px, (min-width: 375px) 144px, 128px";

/**
 * A stat that counts up once when it scrolls into view. The real number is
 * authoritative: it is what renders by default, for reduced motion, while the
 * element is off screen, if the tab is hidden, and the moment the animation
 * ends (a timer backs up requestAnimationFrame, which background tabs pause).
 * Screen readers only ever get the real number.
 */
function CountUp({ end, suffix = "", duration = 1600 }: { end: number; suffix?: string; duration?: number }) {
  const [count, setCount] = useState(end);
  const ref = useRef<HTMLSpanElement>(null);
  const done = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!el || done.current || reduce || typeof IntersectionObserver === "undefined") {
      setCount(end);
      return;
    }
    let raf = 0;
    let timer = 0;
    let running = false;
    const finish = () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      running = false;
      done.current = true;
      setCount(end);
      observer.disconnect();
    };
    const run = () => {
      running = true;
      setCount(0);
      const start = performance.now();
      const tick = (now: number) => {
        const progress = Math.min((now - start) / duration, 1);
        if (progress >= 1) return finish();
        setCount(Math.floor((1 - Math.pow(1 - progress, 3)) * end));
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      timer = window.setTimeout(finish, duration + 100);
    };
    // It starts as soon as any of it is on screen, so the real number is never
    // readable before it drops to 0; scrolled away mid-count, it snaps to the end.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !running && !done.current) run();
      else if (!entry.isIntersecting && running) finish();
    });
    // Already on screen at mount: start from 0 before the first paint.
    const box = el.getBoundingClientRect();
    if (box.height > 0 && box.top < window.innerHeight && box.bottom > 0) run();
    observer.observe(el);
    const onHide = () => { if (document.hidden && running) finish(); };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [end, duration]);

  const real = `${end.toLocaleString("en-US")}${suffix}`;
  return (
    <span ref={ref}>
      <span aria-hidden="true">{count.toLocaleString("en-US")}{suffix}</span>
      <span className="sr-only">{real}</span>
    </span>
  );
}

/** Section kicker: a short orange rule, an index number and small caps. */
function Kicker({ n, children, className = "" }: { n: string; children: React.ReactNode; className?: string }) {
  return (
    <p className={`flex items-center gap-3 text-[11px] sm:text-[12px] font-semibold uppercase tracking-[0.14em] sm:tracking-[0.18em] text-mkt-orange-ink [text-wrap:balance] ${className}`}>
      <span className="hidden sm:block h-px w-8 bg-mkt-orange shrink-0" aria-hidden />
      {n && <span className="font-display italic normal-case tracking-normal text-[15px] text-mkt-muted">{n}</span>}
      <span>{children}</span>
    </p>
  );
}

const services = [
  {
    icon: Search,
    title: "Nationwide Permit Search",
    href: featureIntroPath("permits"),
    description: "Find the permit office for any county or city we list in all 50 states and DC, and search the government portals we support by address, contractor, or company name.",
  },
  {
    icon: Camera,
    title: "SEO Photo Optimizer",
    href: featureIntroPath("media"),
    description: "Watermark, rename, geotag and describe your job photos in one batch. Google strips EXIF on upload, so geotags don't promise a ranking benefit.",
  },
  {
    icon: Eye,
    title: "GMB Monitor",
    href: featureIntroPath("profileGuard"),
    description: "Check your Google Business listings against Google on demand and keep a history of every change a check finds. Includes AI Review Response Generator.",
  },
  {
    icon: Grid3X3,
    title: "GMB Ranking Grid",
    href: featureIntroPath("rankingGrid"),
    description: "Visualize exactly where you rank on Google Maps across your service area. Monitor local keyword performance with a geographic heatmap grid.",
  },
  {
    icon: MapPin,
    title: "GMB Locations Manager",
    href: featureIntroPath("gbp"),
    description: "Manage all your business locations with Semrush-style GBP analytics — search/maps views, interactions, phone calls, and citation campaign tracking.",
  },
  {
    icon: ShieldAlert,
    title: "GBP Reinstatement",
    href: featureIntroPath("reinstatement"),
    description: "Suspended Google Business Profile? Our reinstatement service handles soft and hard suspensions with a proven 4-step recovery process.",
  },
  {
    icon: Crosshair,
    title: "Competitor Intelligence",
    href: featureIntroPath("competitors"),
    description: "See the businesses Google lists for your trade around your town: each one's rating, review count, phone and website, with a careful look at a sample of their reviews.",
  },
  {
    icon: GraduationCap,
    title: "Master Class",
    href: featureIntroPath("masterClass"),
    description: "Complete state-by-state guide to starting a construction business — LLC formation, licensing, bonding, insurance, plus website & SEO training.",
  },
  {
    icon: Users,
    title: "Contractor CRM",
    href: featureIntroPath("crm"),
    description: "Clients, estimates, invoices, pipeline, messaging and payments in one place — its own product, with its own plans.",
  },
  {
    icon: Phone,
    title: `Call Assistant${callAssistantPricing().comingSoon ? " (coming soon)" : ""}`,
    description: "An AI receptionist on your own local number answers 24/7, asks the right questions, files the lead in your CRM and pages the right person for emergencies. Every call logged with transcript and recording. Sold as an add-on.",
    href: CALL_ASSISTANT_PATH,
  },
];

/** A done-for-you card's own page (shared/dfy-pages), by registry key. */
const dfyHref = (key: string) => {
  const page = dfyPageByKey(key);
  return page ? dfyPagePath(page) : DFY_PATH;
};

/** Done-for-you card recipes (the three cards are written out so their testids stay literal). */
const DFY_CARD = "group bg-mkt-card border border-mkt-rule rounded-2xl p-7 hover:border-mkt-ink transition-colors";
const DFY_ICON = "h-11 w-11 rounded-lg border border-mkt-rule bg-mkt-paper flex items-center justify-center text-mkt-ink mb-6 group-hover:border-mkt-orange group-hover:text-mkt-orange transition-colors";
const DFY_TITLE = "font-display font-semibold text-[1.35rem] leading-tight text-mkt-ink";
const DFY_BODY = "text-[15px] text-mkt-ink-soft leading-relaxed mt-2.5";
const DFY_SALES = "mt-5 inline-flex items-center gap-1.5 text-[13px] font-semibold uppercase tracking-[0.12em] text-mkt-orange-ink";
const DFY_LINK = "mt-3 flex w-fit items-center gap-1.5 text-[14px] font-semibold text-mkt-orange-ink hover:underline underline-offset-4";

const COVERAGE_STATES = [
  "Washington", "Florida", "California", "Texas",
  "New York", "Illinois", "Pennsylvania", "Ohio",
  "Georgia", "North Carolina", "Michigan", "Arizona",
  "Colorado", "Virginia", "Oregon", "Nevada",
  "Tennessee", "New Jersey", "Massachusetts", "Indiana",
];

// Testimonials were removed: the three 5-star quotes came in with the Replit
// import (the same one whose government data was fabricated) and nobody could
// vouch for them. Add quotes back only with a real, consenting customer.

export default function LandingPage() {
  const [navVisible, setNavVisible] = useState(true);
  const lastScrollY = useRef(0);
  const { data: user } = useQuery<any>({
    queryKey: ["/api/auth/me"],
  });
  const { data: counts } = usePermitDirectoryCounts();
  const hasVerified = typeof counts?.verifiedPortals === "number";
  const film = BRAND_FILM;
  // Only jurisdictions with a real permit portal behind them are counted (audit lane 6, owner 2026-10-04: the old
  // "Jurisdictions Listed" headline counted all 32,853 directory rows although only ~2% have a portal).
  const stats: { value: number | undefined; suffix?: string; label: string }[] = [
    { value: counts?.withPortal, label: "Permit Portals Linked" },
    { value: counts?.verifiedPortals, label: "Checked Live" },
    { value: 51, label: "States + DC Listed" },
    { value: GROWTH_TOOLS.length, label: "Pro Tools Built In" },
  ];

  const visibleServices = services.filter((svc) => SHOW_COMPETITOR_INTEL || svc.title !== "Competitor Intelligence");
  // The services sit in a hairline grid, three across on desktop; an
  // incomplete last row gets a "see every tool" cell so no cell is left blank.
  const fillerCells = (3 - (visibleServices.length % 3)) % 3;

  useEffect(() => {
    const handleScroll = () => {
      const currentY = window.scrollY;
      if (currentY < 50) {
        setNavVisible(true);
      } else if (currentY > lastScrollY.current) {
        setNavVisible(false);
      } else {
        setNavVisible(true);
      }
      lastScrollY.current = currentY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  return (
    <div className="mkt-editorial min-h-screen bg-mkt-paper text-mkt-ink overflow-x-clip">

      {/* Nav — a navy masthead with an orange rule under it. */}
      <nav className={`app-status-pad sticky top-0 z-50 transition-transform duration-300 bg-mkt-navy border-b-[3px] border-mkt-orange ${navVisible ? "translate-y-0" : "-translate-y-full"}`}>
        <SiteNavBar signedIn={!!user} next="/" />
      </nav>

      {/* Hero — the gator is the cover star, standing on a tape-measure rule.
          Phones: he stands beside the headline (the copy wrapper is
          display:contents there, so its children join the hero grid);
          tablets and desktops: his own column, on the rule. */}
      <section className="relative z-10">
        <div className="absolute inset-0 mkt-grid-paper [mask-image:linear-gradient(to_bottom,black_0%,black_45%,transparent_100%)]" aria-hidden />
        <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 sm:pt-12 md:pt-0 grid grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_1fr] gap-x-3 sm:gap-x-6 md:grid-cols-12 md:grid-rows-none md:gap-x-8 md:items-end">

          {/* Copy */}
          <div className="contents md:block md:col-span-7 md:pt-14 lg:pt-20 md:pb-12 lg:pb-16">
            <Kicker n="" className="animate-in">Your Complete Business-Building Platform</Kicker>
            <h1 className="font-display mt-5 text-mkt-ink">
              <span className="block italic font-medium text-mkt-orange text-[clamp(1rem,calc(12vw-1.375rem),1.5rem)] sm:text-3xl leading-tight mb-2">Construct<span className="font-bold not-italic">HUB</span> —</span>
              <span className="block font-semibold text-[clamp(1.75rem,calc(19vw-2rem),2.6rem)] min-[375px]:text-[clamp(1.75rem,calc(19vw-2.25rem),2.6rem)] min-[480px]:text-[clamp(2.6rem,9vw,3.4rem)] leading-[1.04] sm:text-[3.4rem] md:text-[3.1rem] lg:text-[4.1rem] xl:text-[4.5rem] tracking-[-0.02em]">
                Build Your Business <span className="mkt-marker">From&nbsp;the Ground&nbsp;Up</span>
              </span>
            </h1>

            <p className="col-span-2 mt-6 text-base sm:text-lg text-mkt-ink-soft max-w-[36rem] leading-relaxed animate-in-delay-2">
              Whether you're starting from scratch or scaling an existing operation — we provide every tool, resource, and service you need. From LLC formation and licensing to Google Business Profile care and SEO. And if you don't want to do it yourself, our done-for-you services do the work for you.
            </p>

            <div className="col-span-2 mt-8 max-w-[17.5rem] sm:max-w-none flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-3 animate-in-delay-3">
              <Link href="/auth?mode=signup" rel="nofollow" data-testid="link-hero-signup" className={`${BTN_PRIMARY} ${BTN_LG}`}>
                Create Your Account <ArrowRight className="h-4 w-4" />
              </Link>
              <Link href={DFY_PATH} data-testid="link-hero-dfy" className={`${BTN_OUTLINE} ${BTN_LG}`}>
                <Package className="h-4 w-4" /> Done-For-You Services
              </Link>
            </div>
            <p className="col-span-2 mt-4 text-[15px] text-mkt-ink-soft animate-in-delay-3">
              Not ready to sign up?{" "}
              <Link href="/free-site-scan" className="inline-block whitespace-nowrap font-semibold text-mkt-orange-ink underline decoration-2 decoration-mkt-orange-soft underline-offset-4 hover:decoration-mkt-orange">Free 60-second website scan</Link>
            </p>

            <ul className="col-span-2 mt-9 mb-12 md:mb-0 flex flex-wrap gap-x-6 gap-y-2 text-[14px] text-mkt-ink-soft animate-in-delay-4">
              <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-mkt-orange" /> Free account, no card</li>
              <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-mkt-orange" /> {TRIAL_DAYS}-day free trial on any plan</li>
              <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-mkt-orange" /> Setup in minutes</li>
              <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-mkt-orange" /> Cancel anytime</li>
              <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-mkt-orange" /> Turnkey business building available</li>
            </ul>
          </div>

          {/* The cover — the welcome bubble and the gator; on tablets and
              desktops a navy panel behind him and the rule under his boots. */}
          <div className="relative row-start-1 row-span-2 col-start-2 w-[128px] min-[375px]:w-[144px] sm:w-[170px] md:row-span-1 md:col-start-8 md:col-span-5 md:w-auto md:self-end md:h-[560px] lg:h-[600px] animate-in-delay-2" aria-hidden>
            <div className="hidden md:block absolute right-0 top-[64px] w-[220px] h-[420px] rounded-[28px] lg:top-14 lg:w-[350px] lg:h-[456px] lg:rounded-[32px] bg-mkt-panel mkt-grid-paper-panel" />
            <p className="mkt-bubble relative z-20 px-3 py-2 text-[13px] leading-snug -rotate-2 md:absolute md:left-0 md:top-0 md:w-[200px] md:px-4 md:text-[16px] lg:w-[232px] lg:px-5 lg:py-3 lg:text-[19px]">{WELCOME_LINE}</p>
            <img
              src={HERO_GATOR}
              srcSet={`${HERO_GATOR} 335w, ${HERO_GATOR_2X} 671w`}
              sizes={HERO_GATOR_SIZES}
              width={671}
              height={1024}
              alt=""
              draggable={false}
              decoding="async"
              className="relative z-10 mt-4 w-full h-auto select-none pointer-events-none md:absolute md:mt-0 md:bottom-0 md:left-0 md:w-[270px] md:translate-y-[3px] lg:left-[58px] lg:w-[328px]"
              data-testid="img-hero-gator"
            />
          </div>
        </div>
        <div className="mkt-ruler" aria-hidden />
      </section>

      {/* Stats — by the numbers. */}
      <section id="stats" className="relative bg-mkt-paper-2 border-b border-mkt-rule">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 grid grid-cols-2 lg:grid-cols-4">
          {stats.map((stat, i) => (
            <div
              key={stat.label}
              className={`py-8 lg:py-10 px-4 sm:px-6 ${i % 2 === 1 ? "border-l border-mkt-rule" : ""} ${i >= 2 ? "border-t border-mkt-rule lg:border-t-0 lg:border-l" : ""}`}
            >
              <div className="font-display font-semibold text-[2.5rem] lg:text-[3rem] leading-none text-mkt-ink">
                {typeof stat.value === "number" ? <CountUp end={stat.value} suffix={stat.suffix} /> : "—"}
              </div>
              <p className="mt-3 text-[11px] sm:text-[12px] font-semibold uppercase tracking-[0.12em] sm:tracking-[0.16em] text-mkt-muted [text-wrap:balance]">{stat.label}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Services */}
      <section id="services" className="py-20 lg:py-28 px-4 sm:px-6 lg:px-8">
        <div className="max-w-7xl mx-auto">
          <div className="grid lg:grid-cols-12 gap-6 lg:gap-10 items-end mb-12 lg:mb-14">
            <div className="lg:col-span-7">
              <Kicker n="01">What We Do</Kicker>
              <h2 className="font-display font-semibold text-[2.1rem] sm:text-[2.6rem] lg:text-[3.1rem] leading-[1.05] tracking-[-0.02em] mt-5">
                Everything You Need to Start, Build &amp; <em className="text-mkt-orange">Dominate</em>
              </h2>
            </div>
            <p className="lg:col-span-5 text-[17px] text-mkt-ink-soft leading-relaxed lg:pb-1">
              From forming your LLC to ranking #1 on Google Maps — a full suite of tools and services built by people who ran contracting companies.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-px bg-mkt-rule border border-mkt-rule rounded-2xl overflow-hidden">
            {visibleServices.map((svc, i) => (
              <article
                key={svc.title}
                className="group bg-mkt-paper p-7 lg:p-8 transition-colors hover:bg-mkt-card"
                data-testid={`card-service-${i}`}
              >
                <div className="flex items-start justify-between mb-6">
                  <div className="h-11 w-11 rounded-lg border border-mkt-rule bg-mkt-card flex items-center justify-center text-mkt-ink group-hover:border-mkt-orange group-hover:text-mkt-orange transition-colors">
                    <svc.icon className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <span className="font-display italic text-mkt-muted text-lg leading-none">{String(i + 1).padStart(2, "0")}</span>
                </div>
                <h3 className="font-display font-semibold text-[1.35rem] leading-tight text-mkt-ink mb-2.5">{svc.title}</h3>
                <p className="text-[15px] text-mkt-ink-soft leading-relaxed">{svc.description}</p>
                {svc.href && (
                  <Link href={svc.href} className="mt-4 inline-flex items-center gap-1.5 text-[14px] font-semibold text-mkt-orange-ink hover:underline underline-offset-4" data-testid={`link-service-${i}`}>
                    How it works <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                )}
              </article>
            ))}
            {Array.from({ length: fillerCells }, (_, i) => (
              i === 0 ? (
                <Link key="filler-cta" href="/features" className="hidden lg:flex bg-mkt-paper-2 p-8 flex-col justify-end hover:bg-mkt-card transition-colors" data-testid="link-services-all-features">
                  <span className="font-display italic text-xl text-mkt-ink">The CRM is sold separately.</span>
                  <span className="mt-2 inline-flex items-center gap-2 text-[15px] font-semibold text-mkt-orange-ink">See every tool <ArrowRight className="h-4 w-4" /></span>
                </Link>
              ) : (
                <div key={`filler-${i}`} className="hidden lg:block bg-mkt-paper-2" />
              )
            ))}
          </div>
        </div>
      </section>

      {/* Call Assistant — the voices, a local number, forwarding, Agent Studio, the CRM (components/call-assistant-marketing.tsx). */}
      <CallAssistantSection />

      {/* Done-For-You */}
      <section id="done-for-you" className="py-20 lg:py-28 px-4 sm:px-6 lg:px-8 bg-mkt-paper-2 border-y border-mkt-rule">
        <div className="max-w-7xl mx-auto">
          <div className="grid lg:grid-cols-12 gap-6 lg:gap-10 items-end mb-12 lg:mb-14">
            <div className="lg:col-span-7">
              <Kicker n="02">Turnkey Solutions</Kicker>
              <h2 className="font-display font-semibold text-[2.1rem] sm:text-[2.6rem] lg:text-[3.1rem] leading-[1.05] tracking-[-0.02em] mt-5">
                Don't Want to Do It Yourself? <em className="text-mkt-orange">We'll Build It For You.</em>
              </h2>
            </div>
            <p className="lg:col-span-5 text-[17px] text-mkt-ink-soft leading-relaxed lg:pb-1">
              Our turnkey system handles everything — from filing your LLC to launching your marketing. We process all paperwork, set up your online presence, and get you ready to take jobs. The only thing we can't do is take your licensing exams for you.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5 mb-6">
            <div className={DFY_CARD} data-testid="card-dfy-formation">
              <div className={DFY_ICON}><Briefcase className="h-5 w-5" strokeWidth={1.75} /></div>
              <h3 className={DFY_TITLE}>Business Formation &amp; Filing</h3>
              <p className={DFY_BODY}>LLC, licensing paperwork, bonding, insurance processing, tax registration</p>
              <span className={DFY_SALES} data-testid="text-dfy-sales">{SALES_REP_LABEL}</span>
              <Link href={dfyHref("formation")} className={DFY_LINK} data-testid="link-dfy-formation">What's included <ArrowRight className="h-3.5 w-3.5" /></Link>
            </div>
            <div className={DFY_CARD} data-testid="card-dfy-gmb">
              <div className={DFY_ICON}><Globe className="h-5 w-5" strokeWidth={1.75} /></div>
              <h3 className={DFY_TITLE}>GMB &amp; Website Setup</h3>
              <p className={DFY_BODY}>Full Google Business Profile, professional website, content</p>
              <span className={DFY_SALES} data-testid="text-dfy-sales">{SALES_REP_LABEL}</span>
              <Link href={dfyHref("gmbWebsite")} className={DFY_LINK} data-testid="link-dfy-gmb">What's included <ArrowRight className="h-3.5 w-3.5" /></Link>
            </div>
            <div className={DFY_CARD} data-testid="card-dfy-seo">
              <div className={DFY_ICON}><Megaphone className="h-5 w-5" strokeWidth={1.75} /></div>
              <h3 className={DFY_TITLE}>SEO &amp; Ad Campaigns</h3>
              <p className={DFY_BODY}>Local SEO, Google Ads, LSA setup, citation building</p>
              <span className={DFY_SALES} data-testid="text-dfy-sales">{SALES_REP_LABEL}</span>
              <Link href={dfyHref("seoAds")} className={DFY_LINK} data-testid="link-dfy-seo">What's included <ArrowRight className="h-3.5 w-3.5" /></Link>
            </div>
          </div>

          <div className="relative overflow-hidden bg-mkt-panel text-mkt-panel-ink rounded-2xl" data-testid="card-dfy-bundle">
            <div className="mkt-hazard h-2.5" aria-hidden />
            <div className="absolute inset-0 top-2.5 mkt-grid-paper-panel [mask-image:linear-gradient(to_right,transparent_40%,black_100%)]" aria-hidden />
            <div className="relative p-8 lg:p-12 grid lg:grid-cols-12 gap-8 items-center">
              <div className="lg:col-span-8">
                <h3 className="font-display font-semibold text-[2rem] sm:text-[2.5rem] leading-[1.05] tracking-[-0.02em]">Complete Business Build</h3>
                <p className="mt-4 text-[17px] leading-relaxed opacity-80 max-w-2xl">
                  Everything above as one package. Paid upfront. 4-6 months from start to finish. Excludes licensing exams and prerequisites.
                </p>
              </div>
              <div className="lg:col-span-4 lg:justify-self-end flex flex-col items-stretch sm:items-start lg:items-end gap-3">
                <Link href={SALES_HREF} data-testid="link-dfy-pricing" className={`${BTN_PRIMARY} ${BTN_LG} w-full sm:w-auto`}>
                  {SALES_REP_LABEL} <ArrowRight className="h-4 w-4" />
                </Link>
                <Link href={dfyHref("businessBuild")} data-testid="link-dfy-bundle" className="inline-flex items-center justify-center gap-1.5 text-[15px] font-semibold underline decoration-2 decoration-mkt-orange underline-offset-4">
                  What's in the build <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Plans — every number comes from the price book (shared/plans.ts). */}
      <section id="plans" className="py-20 lg:py-28 px-4 sm:px-6 lg:px-8" data-testid="section-plans">
        <div className="max-w-7xl mx-auto">
          <div className="grid lg:grid-cols-12 gap-6 lg:gap-10 items-end mb-12 lg:mb-14">
            <div className="lg:col-span-7">
              <Kicker n="03">Plans</Kicker>
              <h2 className="font-display font-semibold text-[2.1rem] sm:text-[2.6rem] lg:text-[3.1rem] leading-[1.05] tracking-[-0.02em] mt-5">
                One Plan for Every <em className="text-mkt-orange">Stage</em>
              </h2>
            </div>
            <p className="lg:col-span-5 text-[17px] text-mkt-ink-soft leading-relaxed lg:pb-1">
              A new account's first plan starts with a {TRIAL_LABEL}. Pay monthly, or yearly at {ANNUAL_MONTHS} times the monthly price. The CRM is a separate product with its own plans.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {PLAN_KEYS.map((key, i) => (
              <div key={key} className="bg-mkt-card border border-mkt-rule rounded-2xl p-7 flex flex-col hover:border-mkt-ink transition-colors" data-testid={`card-plan-${key}`}>
                <div className="flex items-baseline justify-between">
                  <h3 className="font-display font-semibold text-[1.4rem] text-mkt-ink">{PLANS[key].name}</h3>
                  <span className="font-display italic text-mkt-muted text-lg leading-none">{String(i + 1).padStart(2, "0")}</span>
                </div>
                <div className="mt-5 font-display font-semibold text-[2.6rem] leading-none text-mkt-ink">
                  {formatUsd(PLANS[key].monthlyCents)}<span className="font-sans text-sm font-medium text-mkt-muted ml-1">/month</span>
                </div>
                <p className="text-[15px] text-mkt-ink-soft mt-4 leading-relaxed">{PLANS[key].tagline}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-center text-[15px] text-mkt-ink-soft" data-testid="text-agency-modules">
            Only the {PLANS.agency.name} plan includes the {joinNames(AGENCY_ONLY_MODULES)}.
          </p>
          <div className="mt-8 flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3">
            <Link href="/pricing" data-testid="link-plans-pricing" className={`${BTN_PRIMARY} ${BTN_LG}`}>
              See Plans &amp; Pricing <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href={SALES_HREF} data-testid="link-plans-sales" className={`${BTN_OUTLINE} ${BTN_LG}`}>
              {SALES_REP_LABEL}
            </Link>
          </div>
        </div>
      </section>

      {/* Coverage */}
      <section id="coverage" className="py-20 lg:py-28 px-4 sm:px-6 lg:px-8 bg-mkt-paper-2 border-y border-mkt-rule">
        <div className="max-w-5xl mx-auto">
          <div className="text-center">
            <Kicker n="04" className="justify-center">Coverage</Kicker>
            <h2 className="font-display font-semibold text-[2.1rem] sm:text-[2.6rem] lg:text-[3.1rem] leading-[1.05] tracking-[-0.02em] mt-5">
              Nationwide <em className="text-mkt-orange">Coverage</em>
            </h2>
            <p className="mt-5 text-[17px] text-mkt-ink-soft leading-relaxed max-w-2xl mx-auto" data-testid="text-coverage-summary">
              {counts ? `${formatCount(counts.total)} county and city jurisdictions` : "County and city jurisdictions"} listed
              across all 50 states and DC{hasVerified ? `, ${formatCount(counts!.verifiedPortals!)} with a verified permit portal link` : ""}.
              Every portal link we show is checked, and links we could not confirm are labeled.
            </p>
          </div>
          <ul className="mt-12 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-8 border-t border-mkt-rule">
            {COVERAGE_STATES.map((state) => (
              <li key={state} className="flex items-center gap-2.5 py-3 border-b border-dotted border-mkt-rule text-[15px] text-mkt-ink">
                <CheckCircle2 className="h-4 w-4 text-mkt-orange shrink-0" /> {state}
              </li>
            ))}
          </ul>
          <p className="mt-5 text-center text-[13px] text-mkt-muted">All 50 states + DC listed &mdash; portal links shown only once checked</p>
        </div>
      </section>

      {/* See it in action — the overview film with the walkthrough link and the social accounts beside it.
          Without the film's manifest it is the slim text-and-buttons band, so the sign-up call below stays in reach. */}
      {film?.video ? (
        <section className="py-16 lg:py-24 px-4 sm:px-6 lg:px-8 bg-mkt-paper-2 border-y border-mkt-rule" data-testid="section-see-it-in-action" aria-labelledby="see-it-in-action-title">
          <div className="max-w-6xl mx-auto grid md:grid-cols-12 gap-8 lg:gap-12 items-center">
            <div className="md:col-span-5 text-center md:text-left">
              <Kicker className="justify-center md:justify-start" n="">Watch</Kicker>
              <h2 id="see-it-in-action-title" className="font-display font-semibold text-[2.1rem] sm:text-[2.6rem] lg:text-[3rem] leading-[1.05] tracking-[-0.02em] mt-5 [text-wrap:balance]">
                See it <em className="text-mkt-orange">in action</em>
              </h2>
              <p className="mt-5 text-[17px] text-mkt-ink-soft leading-relaxed max-w-md mx-auto md:mx-0" data-testid="text-see-it-in-action-film">
                Start with “{film.title}”, the short film about what ConstructHUB is. Then watch the narrated walkthroughs of the tools — here and on our channels.
              </p>
              <div className="mt-8 flex flex-col sm:flex-row items-center md:items-center justify-center md:justify-start gap-x-5 gap-y-3">
                <Link href="/tutorials" data-testid="link-strip-tutorials" className={`${BTN_OUTLINE} ${BTN_LG} w-full sm:w-auto`}>
                  <CirclePlay className="h-5 w-5" aria-hidden="true" /> Watch tutorials
                </Link>
                <SocialLinks tone="paper" label="Follow us" testId="social-landing-strip" />
              </div>
            </div>
            <IntroVideoFrame video={film.video} title={film.title} testId="video-landing-film" className="md:col-span-7" />
          </div>
        </section>
      ) : (
        <section className="py-10 sm:py-12 px-4 sm:px-6 lg:px-8" data-testid="section-see-it-in-action" aria-labelledby="see-it-in-action-title">
          <div className="max-w-5xl mx-auto flex flex-col md:flex-row items-center md:justify-between gap-6 text-center md:text-left">
            <div className="min-w-0">
              <h2 id="see-it-in-action-title" className="font-display font-semibold text-[1.6rem] sm:text-[1.9rem] leading-[1.1] tracking-[-0.02em]">
                See it <em className="text-mkt-orange">in action</em>
              </h2>
              <p className="mt-2 text-[15px] text-mkt-ink-soft leading-relaxed max-w-md">
                Short, narrated walkthroughs of the tools — here and on our channels.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row items-center gap-x-5 gap-y-3 shrink-0">
              <Link href="/tutorials" data-testid="link-strip-tutorials" className={`${BTN_OUTLINE} ${BTN_LG} w-full sm:w-auto`}>
                <CirclePlay className="h-5 w-5" aria-hidden="true" /> Watch tutorials
              </Link>
              <SocialLinks tone="paper" label="Follow us" testId="social-landing-strip" />
            </div>
          </div>
        </section>
      )}

      {/* Final CTA */}
      <section className="relative bg-mkt-navy text-mkt-navy-ink py-24 lg:py-32 px-4 sm:px-6 lg:px-8 overflow-hidden">
        <div className="absolute inset-0 mkt-grid-paper-panel [mask-image:radial-gradient(ellipse_at_center,black_0%,transparent_70%)] opacity-70 dark:opacity-40" aria-hidden />
        <div className="relative max-w-3xl mx-auto text-center">
          <CHLogo height={80} className="mx-auto mb-8" />
          <h2 className="font-display font-semibold text-[2.4rem] sm:text-[3rem] lg:text-[3.5rem] leading-[1.05] tracking-[-0.02em]">
            Ready to Build Your Business?
          </h2>
          <p className="mt-5 text-[17px] leading-relaxed text-mkt-navy-muted max-w-xl mx-auto">
            Use our DIY tools to start and grow at your own pace — or hand the work to us with our done-for-you services. Either way, {BRAND_NAME} has you covered.
          </p>
          <div className="mt-9 flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3">
            <Link href="/auth?mode=signup" rel="nofollow" data-testid="link-cta-signup" className={`${BTN_PRIMARY} ${BTN_LG} px-8`}>
              Create Your Account <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href={SALES_HREF} data-testid="link-cta-consulting" className={`${BTN_OUTLINE_ON_NAVY} ${BTN_LG}`}>
              {SALES_REP_LABEL}
            </Link>
          </div>
        </div>
      </section>

      {/* Footer */}
      {/* Phones: room under the last row (the follow links) for the fixed Gabe launcher, as on the other public footers. */}
      <footer className="relative border-t border-mkt-navy-rule pt-10 pb-24 sm:pb-10 px-4 sm:px-6 lg:px-8 bg-mkt-navy text-mkt-navy-ink">
        <div className="max-w-7xl mx-auto">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            <CHLogo height={30} className="opacity-70" />
            <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[13px] text-mkt-navy-muted">
              <a href="mailto:support@constructhub.us" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-email">support@constructhub.us</a>
              <span aria-hidden className="opacity-40">·</span>
              <Link href="/features" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-features">Features</Link>
              <span aria-hidden className="opacity-40">·</span>
              <Link href="/done-for-you" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-dfy">Done-For-You</Link>
              <span aria-hidden className="opacity-40">·</span>
              <Link href={CALL_ASSISTANT_PATH} className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-call-assistant">Call Assistant</Link>
              <span aria-hidden className="opacity-40">·</span>
              <Link href="/features/guides" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-help">Help</Link>
              <span aria-hidden className="opacity-40">·</span>
              <Link href="/report-issue" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-report-issue">Report an issue</Link>
              <span aria-hidden className="opacity-40">·</span>
              <a href="/terms" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-terms">Terms of Use</a>
              <span aria-hidden className="opacity-40">·</span>
              <a href="/privacy" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-privacy">Privacy Policy</a>
              <span aria-hidden className="opacity-40">·</span>
              <a href="/data-deletion" className="hover:text-mkt-navy-ink transition-colors" data-testid="link-footer-data-deletion">Data Deletion</a>
            </div>
            <p className="text-[13px] text-mkt-navy-muted">
              <span data-testid="text-footer-address">{BUSINESS_ADDRESS}</span>
              <span aria-hidden className="opacity-40 mx-2">·</span>
              {copyrightNotice()}
            </p>
          </div>
          <FooterGuides className="mt-4 text-[13px] text-mkt-navy-muted" />
          <SocialLinks tone="navy" className="mt-4" testId="social-landing-footer" />
        </div>
      </footer>
    </div>
  );
}

/**
 * ConstructHUB Social's landing page (social.<domain>/, signed out). It says what the product does in plain
 * sentences, shows the product as it is (real screens of the social host, taken on a fictional sample brand —
 * client/public/feature-shots/socialSuite-*), the three plans from the price book and the FAQ. No customer
 * counts, testimonials or made-up numbers.
 */
import { Link } from "wouter";
import { BarChart3, CalendarDays, FileText, Inbox, PenSquare, Send, Users, Bot } from "lucide-react";
import { SOCIAL_PLANS, SOCIAL_PRODUCT_NAME, SOCIAL_TRIAL_DAYS, socialPriceLabel } from "@shared/social-plans";
import { SOCIAL_FAQ, SOCIAL_NETWORKS, socialNetworkList } from "@shared/social-site";
import { BTN_OUTLINE, BTN_PRIMARY, CARD, Section, SocialPage, TEXT_LINK } from "./chrome";
import { ComparisonTable, Faq, PlanCards, planButtonClass } from "./plan-cards";

const signupHref = (plan?: string) => `/auth?mode=signup${plan ? `&plan=${plan}` : ""}`;
// The trial is once per account (server/social/billing.ts), so the copy says who gets it.
const trialWords = SOCIAL_TRIAL_DAYS > 0 ? `New accounts get the first ${SOCIAL_TRIAL_DAYS} days free` : "Cancel any time";

const FEATURES: { icon: any; title: string; body: string }[] = [
  { icon: Send, title: "Write once, post everywhere", body: `Write a post, pick the accounts, and it goes out to each one. You can change the wording for a single network before it is sent. Works with ${socialNetworkList()}.` },
  { icon: CalendarDays, title: "A calendar for what is going out", body: "Schedule a post for a day and time, or post it now. The calendar shows every scheduled and published post, by day, for one brand or all of them. On Pro and Agency, a weekly posting schedule gives queued posts the next free time." },
  { icon: Inbox, title: "One inbox for comments", body: "Comments on your posts land in one inbox. Reply, hide or delete a comment without opening each network." },
  { icon: BarChart3, title: "Numbers for each account and post", body: "See the numbers each network reports for every connected account over the last 7 or 28 days, and for each post." },
  { icon: FileText, title: "A log of every post", body: "Every post keeps its status: draft, scheduled, published or failed. When a post fails, the log shows the reason." },
  { icon: Users, title: "Each brand on its own", body: "A brand has its own accounts, calendar, inbox and posts. Switch brands from the menu at the top. Nothing is shared between them." },
];

/**
 * The rest of the product, shot on the same fictional sample brand as the hero image. Below the fold: every
 * image lazy, with its size so the page does not jump while it loads.
 */
const GALLERY: { src: string; alt: string; caption: string }[] = [
  { src: "/feature-shots/socialSuite-2.webp", alt: "The Overview: the brand's connected accounts, its upcoming posts, the week by day, and the next free posting times.", caption: "The Overview: accounts, what is coming up, and the week by day." },
  { src: "/feature-shots/socialSuite-3.webp", alt: "The Calendar: a week with scheduled posts on their days and the posting schedule's free times under them.", caption: "The Calendar: every post by day, with the posting schedule's free times." },
  { src: "/feature-shots/socialSuite-4.webp", alt: "New post: the accounts the post goes to, and Write it for me open with the notes it starts from.", caption: "New post, with Write it for me on Pro and Agency." },
  { src: "/feature-shots/socialSuite-5.webp", alt: "Analytics: posts published, views, likes, comments and shares for the period, by network and by post.", caption: "Analytics: the numbers each network reports, by network and by post." },
  { src: "/feature-shots/socialSuite-6.webp", alt: "The Inbox: published posts with their comment counts, and the chosen post ready to answer.", caption: "The Inbox: comments on your posts, answered in one place." },
];

export default function SocialLandingPage() {
  return (
    <SocialPage testId="social-landing">
      <Section className="pt-14 pb-10 sm:pt-20">
        <div className="max-w-3xl">
          <p className="text-[14px] font-semibold uppercase tracking-[0.12em] text-mkt-orange-ink">{SOCIAL_PRODUCT_NAME}</p>
          <h1 className="mt-3 font-display text-[40px] font-semibold leading-[1.08] sm:text-[58px]" data-testid="text-social-hero">Schedule and publish to every social network from one place.</h1>
          <p className="mt-5 max-w-2xl text-[18px] leading-relaxed text-mkt-ink-soft">
            Connect your accounts, write a post once, and send it to all of them now or at the time you choose. You also get a calendar, an inbox for comments, analytics and a log of every post. For any business.
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Link href={signupHref()} className={BTN_PRIMARY} data-testid="link-social-hero-trial">Start free trial</Link>
            <Link href="/pricing" className={BTN_OUTLINE} data-testid="link-social-hero-pricing">See pricing</Link>
          </div>
          <p className="mt-3 text-[14px] text-mkt-muted">{trialWords}. Plans from {socialPriceLabel("starter")} a month.</p>
        </div>
        <ul className="mt-10 flex flex-wrap gap-2" aria-label="Supported networks" data-testid="social-networks">
          {SOCIAL_NETWORKS.map((n) => <li key={n} className="rounded-full border border-mkt-rule bg-mkt-card px-3.5 py-1.5 text-[14px] font-semibold">{n}</li>)}
        </ul>
      </Section>

      <Section className="pb-14">
        <figure className={`${CARD} overflow-hidden`}>
          <img src="/feature-shots/socialSuite-1.webp" width={1440} height={900} loading="eager" decoding="async"
            alt="The Posts view: a list of scheduled posts for the fictional Sample Coffee Co., each with its network, time and status, and buttons to cancel, move or duplicate it."
            className="block h-auto w-full" data-testid="img-social-product" />
          <figcaption className="border-t border-mkt-rule px-5 py-3 text-[14px] text-mkt-muted">The Posts view: every post with its network, time and status. The business shown is a made-up sample.</figcaption>
        </figure>
      </Section>

      <Section className="pb-16" id="what-it-does">
        <h2 className="font-display text-[32px] font-semibold leading-tight sm:text-[40px]">What it does</h2>
        <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <article key={f.title} className={`${CARD} p-6`}>
              <f.icon className="h-6 w-6 text-mkt-orange-ink" aria-hidden="true" />
              <h3 className="mt-3 text-[18px] font-bold">{f.title}</h3>
              <p className="mt-2 text-[15px] leading-relaxed text-mkt-ink-soft">{f.body}</p>
            </article>
          ))}
        </div>
      </Section>

      <Section className="pb-16" id="see-it">
        <h2 className="font-display text-[32px] font-semibold leading-tight sm:text-[40px]">See it working</h2>
        <p className="mt-3 max-w-2xl text-[16px] text-mkt-ink-soft">Real screens of the product. The business in them is Sample Coffee Co., a made-up shop we use for pictures.</p>
        <div className="mt-8 grid gap-6 md:grid-cols-2">
          {GALLERY.map((g) => (
            <figure key={g.src} className={`${CARD} overflow-hidden`}>
              <img src={g.src} width={1440} height={900} loading="lazy" decoding="async" alt={g.alt} className="block h-auto w-full" />
              <figcaption className="border-t border-mkt-rule px-5 py-3 text-[14px] text-mkt-muted">{g.caption}</figcaption>
            </figure>
          ))}
        </div>
      </Section>

      <div className="bg-mkt-paper-2">
        <Section className="grid gap-8 py-16 md:grid-cols-2">
          <article data-testid="social-landing-writing">
            <Bot className="h-6 w-6 text-mkt-orange-ink" aria-hidden="true" />
            <h2 className="mt-3 font-display text-[28px] font-semibold leading-tight">Writing help and auto mode, on {SOCIAL_PLANS.pro.name}</h2>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              Tell it what your business does and paste a few posts you have written. It drafts new posts in that voice. In auto mode it drafts on the schedule you set, for the accounts you pick.
            </p>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              You choose how it runs: every draft waits for you to approve it, or drafts go out on their own. It only uses what you gave it, and you can edit or cancel any draft.
            </p>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              {SOCIAL_PLANS.pro.name} covers {SOCIAL_PLANS.pro.limits.brands} brands and can send one post to several of them at once.
            </p>
          </article>
          <article data-testid="social-landing-agency">
            <PenSquare className="h-6 w-6 text-mkt-orange-ink" aria-hidden="true" />
            <h2 className="mt-3 font-display text-[28px] font-semibold leading-tight">For marketing agencies, on {SOCIAL_PLANS.agency.name}</h2>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              Run every client from one sign-in. Each client is a brand with its own accounts and posts. There is no limit on brands or connected accounts.
            </p>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              Add team members and choose which clients each one can work on. Group brands into client workspaces.
            </p>
            <p className="mt-3 text-[16px] leading-relaxed text-mkt-ink-soft">
              Use the API to read and create posts from your own tools.
            </p>
          </article>
        </Section>
      </div>

      <Section className="py-16" id="plans">
        <h2 className="font-display text-[32px] font-semibold leading-tight sm:text-[40px]">Plans</h2>
        <p className="mt-3 max-w-2xl text-[16px] text-mkt-ink-soft">Every plan posts to every supported network and has no limit on scheduled posts. {SOCIAL_TRIAL_DAYS > 0 ? `A new account gets the first ${SOCIAL_TRIAL_DAYS} days free on any of them.` : ""}</p>
        <div className="mt-8">
          <PlanCards action={(plan) => <Link href={signupHref(plan)} className={planButtonClass(plan)} data-testid={`link-social-plan-${plan}`}>Start free trial</Link>} />
        </div>
        <p className="mt-5 text-[15px] text-mkt-ink-soft"><Link href="/pricing" className={TEXT_LINK} data-testid="link-social-compare">Compare the plans line by line</Link></p>
        <div className="mt-8 hidden lg:block"><ComparisonTable /></div>
      </Section>

      <section id="faq" className="mx-auto max-w-6xl px-4 pb-16 sm:px-6">
        <h2 className="font-display text-[32px] font-semibold leading-tight sm:text-[40px]">Questions</h2>
        <div className="mt-6"><Faq items={SOCIAL_FAQ} /></div>
      </section>

      <div className="bg-mkt-navy text-mkt-navy-ink">
        <Section className="flex flex-col items-start gap-5 py-14 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="font-display text-[30px] font-semibold leading-tight">Connect your accounts and send your first post today.</h2>
            <p className="mt-2 text-[16px] text-mkt-navy-muted">{trialWords}. Plans from {socialPriceLabel("starter")} a month.</p>
          </div>
          <Link href={signupHref()} className={`${BTN_PRIMARY} shrink-0`} data-testid="link-social-footer-trial">Start free trial</Link>
        </Section>
      </div>
    </SocialPage>
  );
}

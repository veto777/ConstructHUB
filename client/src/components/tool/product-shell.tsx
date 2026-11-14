/**
 * Full-screen tools (owner, 2026-10-12: "create the same format for all other pages … to make this site look more
 * spiffy"): a tool listed in SHELLED_TOOLS renders inside the shared <ToolShell> with its own menu, and the app
 * sidebar is not shown (App.tsx). SEO keeps its own layout (components/seo-tool/layout.tsx), which this mirrors.
 *
 * To give a tool the shell: write its ToolShellConfig (one tool per view, each a real route of App.tsx) and add it
 * to SHELLED_TOOLS. The routes it claims are every tool `path`/`paths` and anything below them.
 */
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { InToolShell } from "@/components/tool/in-shell";
import { Link, useSearch } from "wouter";
import { CHLogo } from "@/components/ch-logo";
import { useSidebar } from "@/components/ui/sidebar";
import { ToolShell, type ToolShellConfig } from "@/components/tool/shell";
import { AllTools } from "@/components/seo-tool/layout";
import { socialNav, useInboxUnread } from "@/components/social-tool/nav";
import { websiteNav } from "@/components/website-tool/nav";
import { trafficNav } from "@/components/traffic-tool/nav";
import { competitorsNav } from "@/components/competitors-tool/nav";
import { callAssistantNav } from "@/components/call-assistant-tool/nav";
import { reviewsNav } from "@/components/reviews-tool/nav";
import { SHOW_COMPETITOR_INTEL, SHOW_GOOGLE_REVIEWS } from "@/lib/features";
import { googleAdsNav } from "@/components/google-ads-tool/nav";
import { googleBusinessNav } from "@/components/google-business-tool/nav";
import { permitsNav } from "@/components/permits-tool/nav";
import { isSocialSite } from "@/lib/site";
import { SOCIAL_PRODUCT_NAME } from "@shared/social-plans";

export type ShelledTool = { nav: () => ToolShellConfig };
export const SHELLED_TOOLS: ShelledTool[] = [
  { nav: socialNav },
  { nav: websiteNav },
  { nav: trafficNav },
  ...(SHOW_COMPETITOR_INTEL ? [{ nav: competitorsNav }] : []),
  { nav: callAssistantNav },
  ...(SHOW_GOOGLE_REVIEWS ? [{ nav: reviewsNav }] : []),
  { nav: googleAdsNav },
  { nav: googleBusinessNav },
  { nav: permitsNav },
];
export { useInToolShell } from "@/components/tool/in-shell";

const owns = (config: ToolShellConfig, location: string) =>
  config.tools.some((t) => [t.path, ...(t.paths ?? [])].some((p) => location === p || location.startsWith(`${p}/`)));

/** The shelled tool an address belongs to, with its config (null: the page keeps the app sidebar). */
export function shelledToolFor(location: string): ToolShellConfig | null {
  for (const t of SHELLED_TOOLS) { const c = t.nav(); if (owns(c, location)) return c; }
  return null;
}

export function ProductToolLayout({ config: fullConfig, actions, banner, footer, children }: { config: ToolShellConfig; actions?: ReactNode; banner?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  const { setOpenMobile } = useSidebar();
  // Admin-only tools (ToolDef.adminOnly) stay out of a customer's menu; the route still belongs to this tool.
  const { data: me } = useQuery<{ isPlatformAdmin?: boolean } | null>({ queryKey: ["/api/auth/me"] });
  const admin = me?.isPlatformAdmin === true;
  const config = admin || !fullConfig.tools.some((t) => t.adminOnly) ? fullConfig : { ...fullConfig, tools: fullConfig.tools.filter((t) => !t.adminOnly) };
  // Social Media: the number beside Inbox is the posts with comments nobody here has opened yet (components/social-inbox.tsx).
  const socialBusiness = new URLSearchParams(useSearch()).get("business");
  const inboxUnread = useInboxUnread(socialBusiness && /^[1-9]\d*$/.test(socialBusiness) ? Number(socialBusiness) : null, config.key === "social" && !!me);
  // ConstructHUB Social on its own host: the Social suite is the whole app. Its own wordmark, and no "All tools"
  // drawer — there is nothing else to open there.
  if (isSocialSite()) {
    return (
      <InToolShell.Provider value>
      <ToolShell config={config} testId={`${config.key}-tool-shell`}
        brand={<Link href="/social-media" aria-label={`${SOCIAL_PRODUCT_NAME} home`} title={`${SOCIAL_PRODUCT_NAME} home`} data-testid="link-tool-home" className="inline-flex items-center gap-1.5"><CHLogo height={26} /><span className="text-[15px] font-bold tracking-tight" data-testid="text-social-wordmark">Social</span></Link>}
        actions={actions} banner={banner} footer={footer} badges={{ inbox: inboxUnread.data?.unread || undefined }}>
        {children}
      </ToolShell>
      </InToolShell.Provider>
    );
  }
  return (
    <InToolShell.Provider value>
    <ToolShell config={config} testId={`${config.key}-tool-shell`}
      brand={<Link href="/" aria-label="ConstructHUB home" title="ConstructHUB home" data-testid="link-tool-home"><CHLogo height={26} /></Link>}
      allToolsNote={`Everything else in ConstructHUB. ${config.label} stays where you left it.`} allTools={(close) => <AllTools close={close} />} onAllToolsPhone={() => setOpenMobile(true)}
      actions={actions} banner={banner} footer={footer} badges={config.key === "social" ? { inbox: inboxUnread.data?.unread || undefined } : undefined}>
      {children}
    </ToolShell>
    </InToolShell.Provider>
  );
}

import { createRoot } from "react-dom/client";
import App from "./App";
import { queryClient } from "./lib/queryClient";
import { installClientErrorReporting } from "./lib/report-client-errors";
import "./index.css";
import { inNativeApp } from "./lib/app-shell";
import { startAdsDoorRecorder } from "./lib/ads-door-recorder";
import { installDivisionFetch } from "./lib/division-workspace";
import { isSocialSite } from "./lib/site";

// Inside the iPhone apps: mark <html class="in-app"> before the first render (lib/app-shell.ts).
inNativeApp();

// Uncaught errors and unhandled rejections reach the issue desk (/admin/issues).
installClientErrorReporting();
// The CRM pages' raw fetch("/api/crm/…") calls carry the division workspace too (lib/division-workspace.ts).
installDivisionFetch();
void startAdsDoorRecorder();

const container = document.getElementById("root")!;
const mount = () => createRoot(container).render(<App />);

// A marketing page arrives prerendered (script/prerender.ts): the full page is
// already on screen. React replaces it on its first render (createRoot clears
// the container — nothing is duplicated), so ask "who is this?" first: the
// first render is then the page itself, not the loading spinner the app shows
// while /api/auth/me is pending. The wait is capped so a slow API never holds
// the page back.
if (container.hasAttribute("data-prerendered")) {
  const me = queryClient.prefetchQuery({ queryKey: ["/api/auth/me"] });
  const cap = new Promise((resolve) => setTimeout(resolve, 2500));
  // ConstructHUB Social's pages are their own chunk: have it ready too, so the snapshot is replaced by the page, not a blank.
  const social = isSocialSite() ? import("@/social-site/app").catch(() => null) : null;
  void Promise.race([Promise.all([me, social]), cap]).finally(mount);
} else {
  mount();
}

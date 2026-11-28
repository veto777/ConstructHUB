import type { HelpDraft } from "../../types";

/** Written from client/src/components/social-analytics.tsx and social-insights.tsx (the Analytics view) as they run. */
const entry: HelpDraft = {
  key: "social-media.analytics", parent: "social-media", group: "Tools", route: "/social-media", title: "Social Media → Analytics",
  whatItIs: "How the business’s published posts and connected accounts are doing.",
  whatItDoes: "For the last 7, 30 or 90 days it shows posts published, views, likes and reactions, comments and shares, each with its change against the same number of days before. Success rate is published posts out of published plus failed, and Failed posts opens them in Posts. By network breaks the period down per network. Top posts ranks posts by views, or by likes, comments and shares when no network gave views, with a link to each live post. Best times to post shows the average likes, comments and shares per post by weekday and hour. Below, one tile per connected account shows followers and the reach, views and engagement the network reports.",
  howToUse: [
    "Open Analytics for the business, or for all clients.",
    "Switch between 7, 30 and 90 days.",
    "Read By network to compare networks, and Top posts to see what worked.",
    "Choose Failed posts to open them and retry.",
    "For one post’s own numbers, or to delete it from its network, open Posts → Published.",
  ],
  howItWorks: "A post counts in the period it went out in. Its numbers are read from the network a few times a day for its first 30 days and kept, so the page opens at once; the page says when they were last refreshed. Views use the network’s reach when it gives no view count. Some networks do not share post numbers with other apps; those show a dash and are left out of the totals. When the days before had no posts, the change is left blank instead of a percentage. Best times needs at least five posts with numbers.",
};
export default entry;

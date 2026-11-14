import type { HelpDraft } from "../../types";

/** Written from client/src/components/social-logs.tsx (the Logs view) and server/social/log.ts as they run. */
const entry: HelpDraft = {
  key: "social-media.logs", parent: "social-media", group: "Tools", route: "/social-media", title: "Social Media → Logs",
  whatItIs: "A record of everything that happened to the business’s posts and social accounts, newest first.",
  whatItDoes: "It lists one line per action with its time, a status (Success, Error or Info), the action, the account and network, and a detail. A published post’s line carries its link, and a failed one carries the sentence the network gave. Account lines show when an account was connected, disconnected or started asking to be reconnected. Filter by status or platform, search the text, and choose Load more for older lines. Open post jumps to that post in Posts.",
  howToUse: [
    "Open Logs for the business, or for all clients.",
    "Set Status to Error to see only what went wrong.",
    "Pick a platform or search for words from a post or an error.",
    "Choose Open post on a line to see that post and retry it, move it to drafts, duplicate it or delete it.",
    "Choose Load more to read older lines.",
  ],
  howItWorks: "Each line is written when the action happens: creating, scheduling, approving, editing, cancelling, retrying, duplicating or deleting a post, sending it, the network confirming or refusing it, comments you add, reply to, hide or delete, and drafts written for you. Lines are kept for 90 days. A line about a post that was deleted later stays, marked Post deleted. The list refreshes every 30 seconds, and times show in your browser’s time zone.",
};
export default entry;

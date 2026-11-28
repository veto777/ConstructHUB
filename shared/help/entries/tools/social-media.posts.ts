import type { HelpDraft } from "../../types";

/** Written from client/src/pages/social-media.tsx (the Posts view) as it runs. */
const entry: HelpDraft = {
  key: "social-media.posts", parent: "social-media", group: "Tools", route: "/social-media", title: "Social Media → Posts",
  whatItIs: "Every post for the business or for all clients: drafts, scheduled, published and failed, newest first.",
  whatItDoes: "It lists the posts with their network, time and status, 25 per page, and refreshes the status every 15 seconds. The menu and toolbar narrow the list by status, day, platform or words in the text. Edit, save, approve or cancel a draft in its row, or select a page of drafts and scheduled posts to approve or cancel together, up to 100 at a time. A failed post shows the network’s error with Retry, Move to drafts, Duplicate and Delete; Retry all failed queues up to 100 failed posts again. A published post shows its likes, comments, shares and views when the network reports them.",
  howToUse: [
    "Open Posts and pick All, Drafts, Scheduled, Published or Failed in the menu.",
    "Search the text or filter by a day, a status or a platform to find a post.",
    "Open a draft, edit its text and save it, or approve it to queue it as written.",
    "Choose Select this page of posts, then Approve selected drafts or Cancel selected posts, to act on many at once.",
    "On a failed post, read the error, then choose Retry, Move to drafts to edit it first, Duplicate or Delete.",
  ],
  howItWorks: "Published means the network confirmed it, queued means it is waiting for its time, and unconfirmed means the network did not answer clearly, so check the account before posting again: Retry and Move to drafts ask you to confirm first, because sending it again may publish it twice. Move to drafts keeps the text, media and scheduled time. Duplicate copies the text, media, accounts and each network’s wording into New post, and nothing is saved until you save or post there. Delete removes a draft, a cancelled or a failed post for good. An unsaved draft edit is kept in this browser, and bulk approval waits until every selected draft is saved, so what goes out is what you see. Cancelling stops drafts and queued posts, but a post already handed to a network cannot be pulled back. Times show in your browser’s time zone.",
};
export default entry;

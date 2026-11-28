import type { HelpDraft } from "../../types";

/** Written from client/src/components/social-inbox.tsx (the Inbox view) as it runs. */
const entry: HelpDraft = {
  key: "social-media.inbox", parent: "social-media", group: "Tools", route: "/social-media", title: "Social Media → Inbox",
  whatItIs: "The comments on the business’s published posts, answered from one place.",
  whatItDoes: "The left side lists your published posts, the ones with comments first and the latest new comment on top, each with its network, the start of its text and its comment count. A dot marks a post with comments you have not opened, and the menu shows how many such posts there are. The right side shows the chosen post’s comments, where you can add a comment, reply, hide or delete, as far as the network allows. Filter the list by network or account.",
  howToUse: [
    "Open Inbox for the business, or for all clients.",
    "Pick a post on the left; its comments load on the right and its dot clears.",
    "Type a reply and send it, or hide or delete a comment where the network allows it.",
    "Use the Network and Account filters to narrow the list.",
    "For a network that keeps comments to itself, use the link to open the post there.",
  ],
  howItWorks: "The comments on the right are read live from the network when you open a post, for accounts connected through ConstructHUB’s own apps. The comment counts and dots on the left come from numbers refreshed a few times a day, so a brand-new comment can take a few hours to show there. What you have opened is remembered for your sign-in only. Hide and Delete are shown only when the network allows that action for the comment, and a reply is posted under your account on the network.",
};
export default entry;

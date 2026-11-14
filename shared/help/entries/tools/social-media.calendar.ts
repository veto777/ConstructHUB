import type { HelpDraft } from "../../types";

/** Written from client/src/components/social-week.tsx and social-queue.tsx (the Calendar view) as they run. */
const entry: HelpDraft = {
  key: "social-media.calendar", parent: "social-media", group: "Tools", route: "/social-media", title: "Social Media → Calendar",
  whatItIs: "A week of posts, day by day, and the weekly times your queued posts go out.",
  whatItDoes: "It shows seven days with each post’s network, time, status and the start of its text; today is marked. Previous week, Today and Next week move the week. For one business, the free times of its posting schedule show in the week as faint Open slot lines, and Move on a scheduled post sends it to another free time or to any time you type. Below the week, Posting schedule lists the times for each weekday: add a slot, remove one, or start from a preset such as Weekdays 9:00 and 17:00. New post opens the composer for the business.",
  howToUse: [
    "Open Calendar; the current week is shown with today marked.",
    "Use Previous week and Next week to look ahead or back, and Today to return.",
    "Under Posting schedule, pick a preset or choose Add slot under a day, set the time (and, if you like, one network it is kept for), and choose Save posting schedule.",
    "Choose Move on a scheduled post, then pick a free time or type another one.",
    "In New post, choose Add to queue to give a post the next free time.",
  ],
  howItWorks: "Each day is read from the same Posts list, narrowed to that day in your browser’s timezone, so the calendar and the list always agree. The posting schedule has its own timezone, shown in the panel, and a 9:00 slot stays at 9:00 on that clock when the clocks change. A slot counts as free while no scheduled post of the business sits on that exact time. Changing the schedule does not move posts that already have a time. The week refreshes once a minute. In the all-clients view each post also names its business, and the posting schedule is set per business.",
};
export default entry;

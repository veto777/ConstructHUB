/**
 * The YouTube fields of the Social Media composer, when the channel is connected through ConstructHUB's own Google
 * sign-in (server/social/native-youtube.ts): who can see the video, optional tags, and the two answers YouTube requires
 * of the uploader — made for kids (no default) and the Community Guidelines / rights confirmation. Same wording as
 * the YouTube panel (social-youtube.tsx), which Google's audit covers; the post text is the video's description.
 */
import type { Destination } from "@shared/social";
import { Input } from "@/components/ui/input";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
const isVideo = (u: string) => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(u);

/** Why this YouTube destination cannot be posted or scheduled yet ("" when it can). A draft can wait for these. */
export function youtubeProblem(d: Destination, media: string[]): string {
  if (!d.title?.trim()) return "YouTube: enter a title for the video.";
  if ((d.title ?? "").trim().length > 100 || /[<>]/.test(d.title ?? "")) return "YouTube: a title is at most 100 characters, without < or >.";
  if (media.length !== 1 || !isVideo(media[0])) return "YouTube: attach exactly one video (MP4 or MOV), without photos.";
  if (d.madeForKids === undefined) return "YouTube: answer whether the video is made for kids.";
  if (!d.youtubeCertified) return "YouTube: tick the box confirming the Community Guidelines and your rights to the video.";
  return "";
}

export function YouTubePostPanel({ accountId, d, onChange }: { accountId: string; d: Destination; onChange: (patch: Partial<Destination>) => void }) {
  return (
    <div className="space-y-3" data-testid={`youtube-post-${accountId}`}>
      <p className="text-xs g-text-2">One video per post. The title above is the video's title ({(d.title ?? "").length}/100); the post text is its description.</p>
      <label className="block space-y-1.5">
        <span className="text-sm font-medium">Tags <span className="font-normal g-text-2">(optional, separated by commas)</span></span>
        <Input value={d.tags ?? ""} maxLength={600} onChange={(e) => onChange({ tags: e.target.value || undefined })} placeholder="roofing, tampa, metal roof" data-testid="input-youtube-post-tags" />
      </label>
      <label className="block max-w-xs space-y-1.5">
        <span className="text-sm font-medium">Who can see it</span>
        <select className={selectClass} value={d.privacy} onChange={(e) => onChange({ privacy: e.target.value as Destination["privacy"] })} data-testid="select-youtube-post-privacy">
          <option value="private">Private — only you</option>
          <option value="unlisted">Unlisted — anyone with the link</option>
          <option value="public">Public — everyone</option>
        </select>
      </label>
      <p className="text-xs g-text-2">The setting you choose here is what YouTube applies to the video. You can change it at any time in YouTube Studio.</p>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">Is this video made for kids? <span className="font-normal g-text-2">(YouTube requires an answer)</span></legend>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="radio" name={`yt-kids-${accountId}`} checked={d.madeForKids === false} onChange={() => onChange({ madeForKids: false })} data-testid="radio-youtube-post-kids-no" /> No, it is not made for kids</label>
          <label className="flex items-center gap-2"><input type="radio" name={`yt-kids-${accountId}`} checked={d.madeForKids === true} onChange={() => onChange({ madeForKids: true })} data-testid="radio-youtube-post-kids-yes" /> Yes, it is made for kids</label>
        </div>
      </fieldset>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={!!d.youtubeCertified} onChange={(e) => onChange({ youtubeCertified: e.target.checked })} data-testid="checkbox-youtube-post-certify" />
        <span>
          I confirm this video complies with{" "}
          <a className="g-link" href="https://www.youtube.com/howyoutubeworks/policies/community-guidelines/" target="_blank" rel="noopener noreferrer">YouTube’s Community Guidelines</a>{" "}
          and that I own the rights to it, or have permission to publish everything in it. <span className="g-text-2">(Required)</span>
        </span>
      </label>
    </div>
  );
}

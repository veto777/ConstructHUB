/**
 * Posts → "Import posts": upload a CSV file of posts (or paste it), see every row checked before anything is saved,
 * then create them as drafts, schedule the ones that have a date, or add each to the posting schedule's next free
 * times — up to 500 at a time. The server reads the file (server/social/import-csv.ts) and creates each row the way
 * the composer would, so a row a network would refuse is named with its row number and the rest still go in.
 *
 * Dates without a timezone are read in the brand's timezone (Auto mode's setting), shown here and changeable.
 * Posts go to the accounts mapped to this business; a row's own "networks" column narrows that.
 */
import { useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Notice } from "@/components/app-ui";
import { GooglePill } from "@/components/google";
import { NetworkIcon, networkName } from "@/components/social-week";
import { destinationLabel } from "@/components/social-drafts";
import { socialHref } from "@/components/social-tool/nav";
import type { Destination } from "@shared/social";
import { businessWord } from "@/lib/site";
import { Upload } from "lucide-react";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
const MAX_BYTES = 2_000_000;
type Row = { row: number; text: string; scheduledAt: string | null; mediaUrls: string[]; networks: string[]; errors: string[] };
type Preview = { timezone: string; rows: Row[]; problems: string[]; valid: number; invalid: number };
type Result = { created: number; failed: number; timezone: string; results: { row: number; ok: boolean; state?: string; error?: string }[] };
type Account = { id: string; name?: string; pages?: { id: string; name?: string }[]; boards?: { id: string; name?: string }[] };

const zones = (): string[] => { try { return (Intl as any).supportedValuesOf("timeZone") as string[]; } catch { return []; } };

export function ImportPosts({ businessId, destinations, accounts, disabled, onDone }: {
  businessId: number | null;
  /** The accounts mapped to this business: where imported posts go. */
  destinations: Destination[];
  accounts: Account[];
  disabled?: boolean;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [csv, setCsv] = useState(""), [fileName, setFileName] = useState(""), [pasting, setPasting] = useState(false);
  const [timezone, setTimezone] = useState("");
  const [mode, setMode] = useState<"draft" | "schedule" | "queue">("draft");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [problem, setProblem] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const scope = `businessId=${businessId}`;
  const allZones = useMemo(zones, []);
  const preview = useMutation({
    mutationFn: async (v: { csv: string; timezone?: string }) => (await apiRequest("POST", `/api/social/import/preview?${scope}`, { csv: v.csv, ...(v.timezone ? { timezone: v.timezone } : {}) })).json() as Promise<Preview>,
    onMutate: () => setProblem(""),
    onSuccess: (p) => setTimezone(p.timezone),
    onError: (e) => setProblem(apiErrorMessage(e)),
  });
  const run = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social/import?${scope}`, { csv, timezone, mode, destinations, requestId })).json() as Promise<Result>,
    onMutate: () => setProblem(""),
    onSuccess: () => onDone(),
    onError: (e) => setProblem(apiErrorMessage(e)),
  });
  const reset = () => { setCsv(""); setFileName(""); setPasting(false); setProblem(""); setMode("draft"); setRequestId(crypto.randomUUID()); preview.reset(); run.reset(); if (file.current) file.current.value = ""; };
  const load = (text: string, name = "") => { setCsv(text); setFileName(name); run.reset(); setRequestId(crypto.randomUUID()); if (text.trim()) preview.mutate({ csv: text, timezone: timezone || undefined }); else preview.reset(); };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > MAX_BYTES) { setProblem("That file is too large. Keep an import under 2 MB (pictures go in as links, not in the file)."); return; }
    load(await f.text(), f.name);
  };
  const p = preview.data, done = run.data;
  const dated = p ? p.rows.filter((r) => !r.errors.length && r.scheduledAt).length : 0;
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { timeZone: timezone || undefined, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <>
      <GooglePill size="sm" icon={Upload} label="Import posts" disabled={disabled} onClick={() => { reset(); setOpen(true); }} testId="button-import-posts" />
      <Dialog open={open} onOpenChange={(o) => { if (!run.isPending) setOpen(o); }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-4xl" data-testid="dialog-import-posts">
          <DialogHeader>
            <DialogTitle>Import posts</DialogTitle>
            <DialogDescription>Bring in up to 500 posts from a spreadsheet saved as CSV. You see every row before anything is saved.</DialogDescription>
          </DialogHeader>
          {done ? (
            <div className="space-y-3" data-testid="import-result">
              <Notice tone={done.created ? "success" : "danger"} testId="notice-import-result">
                {done.created
                  ? `${done.created} post${done.created === 1 ? "" : "s"} imported: ${([["queued", "added to the queue"], ["scheduled", "scheduled"], ["draft", "saved as drafts"]] as const)
                      .map(([s, label]) => { const n = done.results.filter((r) => r.state === s).length; return n ? `${n} ${label}` : ""; })
                      .filter(Boolean).join(", ")}.`
                  : "No posts were imported."}
                {done.failed > 0 && ` ${done.failed} row${done.failed === 1 ? " was" : "s were"} skipped — fix ${done.failed === 1 ? "it" : "them"} in your file and import just ${done.failed === 1 ? "that row" : "those rows"}.`}
              </Notice>
              {done.failed > 0 && (
                <ul className="max-h-64 space-y-1 overflow-y-auto text-sm" data-testid="list-import-skipped">
                  {done.results.filter((r) => !r.ok).map((r) => <li key={r.row}><span className="font-medium">Row {r.row}:</span> {r.error}</li>)}
                </ul>
              )}
              <DialogFooter>
                <GooglePill label="Import another file" onClick={reset} />
                <GooglePill variant="solid" label={mode === "queue" ? "Open scheduled posts" : "Open drafts"} href={socialHref("posts", String(businessId), { state: mode === "queue" ? "queued" : "draft" })} onClick={() => setOpen(false)} testId="link-import-drafts" />
              </DialogFooter>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-2 text-sm">
                <p>
                  Columns: <code>text</code> (the post), and if you like <code>scheduled_at</code> (like 2026-12-01 09:30 or 12/1/2026 9:30 AM), <code>media_urls</code> (public
                  links, separated by |) and <code>networks</code> (like facebook|instagram; empty means every account below).
                </p>
                <a className="g-link" href={`/api/social/import/template?${scope}`} download="social-posts-template.csv" data-testid="link-import-template">Download the template</a>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input ref={file} type="file" accept=".csv,text/csv" className="sr-only" aria-label="CSV file" onChange={(e) => void pick(e.target.files?.[0])} data-testid="input-import-file" />
                <GooglePill variant="solid" icon={Upload} label={fileName ? "Choose another file" : "Choose a CSV file"} onClick={() => file.current?.click()} testId="button-import-choose" />
                <GooglePill variant="quiet" label={pasting ? "Hide the paste box" : "Or paste it"} onClick={() => setPasting(!pasting)} testId="button-import-paste" />
                {fileName && <span className="text-sm text-muted-foreground" data-testid="text-import-file">{fileName}</span>}
              </div>
              {pasting && (
                <div className="space-y-2">
                  <Textarea rows={6} aria-label="CSV text" value={csv} onChange={(e) => { setCsv(e.target.value); setFileName(""); }} placeholder={"text,scheduled_at,media_urls,networks\nWe are open this Saturday!,2026-12-05 09:00,,facebook"} data-testid="input-import-csv" />
                  <GooglePill size="sm" label="Check these rows" disabled={!csv.trim() || preview.isPending} onClick={() => load(csv)} testId="button-import-check" />
                </div>
              )}
              {preview.isPending && <p className="text-sm text-muted-foreground" role="status">Checking the rows…</p>}
              {problem && <Notice tone="danger" testId="alert-import-problem">{problem}</Notice>}
              {p && p.problems.map((m) => <Notice key={m} tone="danger" testId="alert-import-file">{m}</Notice>)}
              {p && !p.problems.length && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Dates in the file are in</span>
                      <select className={selectClass} aria-label="Timezone for dates" value={timezone} onChange={(e) => { setTimezone(e.target.value); preview.mutate({ csv, timezone: e.target.value }); }} data-testid="select-import-timezone">
                        {[...new Set([timezone, ...allZones])].filter(Boolean).map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
                      </select>
                      <span className="block text-xs text-muted-foreground">This brand’s timezone. A date that names its own offset (like …-05:00) is kept as written.</span>
                    </label>
                    <fieldset className="space-y-1.5">
                      <legend className="text-sm font-medium">What to do with them</legend>
                      <label className="flex items-center gap-2 text-sm"><input type="radio" name="import-mode" checked={mode === "draft"} onChange={() => setMode("draft")} data-testid="radio-import-draft" /> Save all as drafts</label>
                      <label className="flex items-center gap-2 text-sm"><input type="radio" name="import-mode" checked={mode === "schedule"} onChange={() => setMode("schedule")} disabled={!dated} data-testid="radio-import-schedule" /> Schedule the {dated} with a date; the rest are drafts</label>
                      <label className="flex items-center gap-2 text-sm"><input type="radio" name="import-mode" checked={mode === "queue"} onChange={() => setMode("queue")} data-testid="radio-import-queue" /> Add each to the queue — every post takes the next free time in your posting schedule</label>
                      {mode === "queue" && <p className="text-xs text-muted-foreground">Dates in the file are ignored. No times yet? <a className="g-link" href={socialHref("calendar", String(businessId))}>Set your posting times</a> first.</p>}
                    </fieldset>
                  </div>
                  <div className="space-y-1 text-sm" data-testid="text-import-destinations">
                    <p className="font-medium">Posts go to</p>
                    {destinations.length
                      ? <p className="flex flex-wrap gap-x-3 gap-y-1">{destinations.map((d) => <span key={`${d.accountId}:${d.pageId ?? ""}:${d.boardId ?? ""}`} className="inline-flex items-center gap-1"><NetworkIcon platform={d.platform} />{destinationLabel(d, accounts)}</span>)}</p>
                      : <p className="text-destructive">No accounts are set for this {businessWord()} yet. Choose them under Accounts, then import.</p>}
                  </div>
                  <p className="text-sm" data-testid="text-import-summary">
                    <span className="font-medium">{p.valid} row{p.valid === 1 ? "" : "s"} ready.</span>{p.invalid > 0 && <span className="text-destructive"> {p.invalid} with a problem — {p.invalid === 1 ? "it" : "they"} will be skipped.</span>}
                  </p>
                  <div className="max-h-[40vh] overflow-auto rounded-md border">
                    <table className="g-table" data-testid="table-import-preview">
                      <thead><tr><th>Row</th><th>Text</th><th>When</th><th>Media</th><th>Networks</th><th>Check</th></tr></thead>
                      <tbody>
                        {p.rows.map((r) => (
                          <tr key={r.row} data-testid={`row-import-${r.row}`} className={r.errors.length ? "bg-destructive/5" : undefined}>
                            <td className="tabular-nums">{r.row}</td>
                            <td className="min-w-[14rem] max-w-[24rem] whitespace-pre-wrap break-words">{r.text.length > 220 ? `${r.text.slice(0, 219)}…` : r.text}</td>
                            <td className="whitespace-nowrap">{r.scheduledAt ? when(r.scheduledAt) : <span className="g-text-2">No date</span>}</td>
                            <td className="tabular-nums">{r.mediaUrls.length || <span className="g-text-2">—</span>}</td>
                            <td>{r.networks.length ? r.networks.map(networkName).join(", ") : <span className="g-text-2">All</span>}</td>
                            <td className="min-w-[12rem]">{r.errors.length ? <span className="text-destructive">{r.errors.join(" ")}</span> : <span className="g-open">Ready</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
              <DialogFooter>
                <GooglePill label="Cancel" disabled={run.isPending} onClick={() => setOpen(false)} />
                <GooglePill variant="solid" disabled={!p || !!p.problems.length || !p.valid || !destinations.length || run.isPending || preview.isPending}
                  label={run.isPending ? "Importing…" : p?.valid ? `Import ${p.valid} post${p.valid === 1 ? "" : "s"}` : "Import"} onClick={() => run.mutate()} testId="button-import-run" />
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

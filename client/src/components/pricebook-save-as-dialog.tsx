import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";

/** Mount for each save attempt; cancel leaves the caller's unsaved form intact. */
export function PricebookSaveAsDialog({ itemId, originalName, fields, onCancel, onSaved, canChangeCompany = false }: {
  itemId: string; originalName: string; fields: Record<string, unknown>;
  onCancel: () => void; onSaved: (item: any, kind: "copy" | "company") => void;
  /** The company owner may also change the company template itself, for everyone. */
  canChangeCompany?: boolean;
}) {
  const [name, setName] = useState(`${originalName} (my version)`);
  const save = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/crm/pricebook/items/${itemId}/save-as`, { ...fields, name: name.trim() })).json(),
    onSuccess: (item) => {
      queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/crm/pricebook/items") });
      onSaved(item, "copy");
    },
  });
  const [confirmCompany, setConfirmCompany] = useState(false);
  const change = useMutation({
    mutationFn: async () => (await apiRequest("PATCH", `/api/crm/pricebook/items/${itemId}?company=1`, fields)).json(),
    onSuccess: (item) => {
      queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/crm/pricebook/items") });
      onSaved(item, "company");
    },
  });
  const busy = save.isPending || change.isPending;
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
    <DialogContent data-testid="dialog-save-own-template">
      <DialogHeader><DialogTitle>Save as your own template?</DialogTitle>
        <DialogDescription>{originalName} is a company template, so it stays as it is. Your changes can be saved as a new template in My templates.</DialogDescription>
      </DialogHeader>
      <Label htmlFor="own-template-name">Name</Label>
      <Input id="own-template-name" data-testid="input-own-template-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
      {save.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(save.error)}</p>}
      {change.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(change.error)}</p>}
      {canChangeCompany && (
        <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="company-template-owner">
          {confirmCompany ? (
            <div className="space-y-2">
              <p><b>Change {originalName} for everyone?</b> Your whole team will see the new version, and new estimates will use it.</p>
              <div className="flex gap-2">
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => change.mutate()} data-testid="button-confirm-change-company-template">Yes, change it for everyone</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmCompany(false)}>Back</Button>
              </div>
            </div>
          ) : (
            <p>As the owner, you can also change the company template itself.{" "}
              <button type="button" className="font-medium text-primary hover:underline" disabled={busy} onClick={() => setConfirmCompany(true)} data-testid="button-change-company-template">Change the company template</button>
            </p>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" data-testid="button-cancel-own-template" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button data-testid="button-save-own-template" disabled={busy || !name.trim() || name.trim().toLowerCase() === originalName.trim().toLowerCase()} onClick={() => save.mutate()}>Save as new template</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

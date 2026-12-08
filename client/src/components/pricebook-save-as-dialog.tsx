import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";

/** Mount for each save attempt; cancel leaves the caller's unsaved form intact. */
export function PricebookSaveAsDialog({ itemId, originalName, fields, onCancel, onSaved }: {
  itemId: string; originalName: string; fields: Record<string, unknown>;
  onCancel: () => void; onSaved: (item: any) => void;
}) {
  const [name, setName] = useState(`${originalName} (my version)`);
  const save = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/crm/pricebook/items/${itemId}/save-as`, { ...fields, name: name.trim() })).json(),
    onSuccess: (item) => {
      queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/crm/pricebook/items") });
      onSaved(item);
    },
  });
  return <Dialog open onOpenChange={(open) => { if (!open && !save.isPending) onCancel(); }}>
    <DialogContent data-testid="dialog-save-own-template">
      <DialogHeader><DialogTitle>Save as your own template?</DialogTitle>
        <DialogDescription>{originalName} is a company template, so it stays as it is. Your changes can be saved as a new template in My templates.</DialogDescription>
      </DialogHeader>
      <Label htmlFor="own-template-name">Name</Label>
      <Input id="own-template-name" data-testid="input-own-template-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
      {save.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(save.error)}</p>}
      <DialogFooter>
        <Button variant="outline" data-testid="button-cancel-own-template" disabled={save.isPending} onClick={onCancel}>Cancel</Button>
        <Button data-testid="button-save-own-template" disabled={save.isPending || !name.trim() || name.trim().toLowerCase() === originalName.trim().toLowerCase()} onClick={() => save.mutate()}>Save as new template</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

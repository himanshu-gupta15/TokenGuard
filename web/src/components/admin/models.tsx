"use client";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api, isApiError } from "@/lib/api";
import { num } from "@/lib/format";
import { PROVIDERS, type List, type ModelRecord, type ModelRoute } from "@/lib/types";

const MAX_ROUTES = 8;
/** Routes need a stable id for drag-and-drop; provider + upstream model is unique within a model. */
const routeId = (r: ModelRoute) => `${r.provider}:${r.upstream_model}`;

function SortableRoute({ route, index, onRemove, canRemove }: { route: ModelRoute; index: number; onRemove: () => void; canRemove: boolean }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: routeId(route) });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-center gap-3 rounded-lg border bg-card px-3 py-2 text-sm ${isDragging ? "z-10 shadow-lg" : ""}`}
      data-testid="route-row"
    >
      <button type="button" className="cursor-grab touch-none rounded p-1 text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Move ${route.provider} ${route.upstream_model}`} {...attributes} {...listeners}>
        <GripVertical className="size-4" aria-hidden />
      </button>
      <span className="w-16 text-xs text-muted-foreground">{index === 0 ? "primary" : `fallback ${index}`}</span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{route.provider}</span> <span className="font-mono text-xs">{route.upstream_model}</span>
      </span>
      <span className="hidden text-xs text-muted-foreground sm:inline">{num(route.context_window)} ctx</span>
      <span className="hidden gap-1 md:flex">
        {route.supports_tools ? <Badge variant="outline">tools</Badge> : null}
        {route.supports_vision ? <Badge variant="outline">vision</Badge> : null}
        {route.supports_json_mode ? <Badge variant="outline">json</Badge> : null}
      </span>
      <Button type="button" variant="ghost" size="icon" onClick={onRemove} disabled={!canRemove} aria-label={`Remove ${route.provider} ${route.upstream_model}`}>
        <Trash2 className="size-4" aria-hidden />
      </Button>
    </li>
  );
}

function AddRoute({ onAdd, existing }: { onAdd: (r: ModelRoute) => void; existing: ModelRoute[] }) {
  const [provider, setProvider] = useState<string>("openai");
  const [model, setModel] = useState("");
  const [ctx, setCtx] = useState("128000");
  const [tools, setTools] = useState(true);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2 rounded-lg border border-dashed p-3">
      <div className="grid gap-2 sm:grid-cols-[8rem_1fr_8rem_auto_auto] sm:items-end">
        <div className="space-y-1">
          <Label htmlFor="r-provider" className="text-xs">
            Provider
          </Label>
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger id="r-provider" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PROVIDERS.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="r-model" className="text-xs">
            Upstream model
          </Label>
          <Input id="r-model" value={model} onChange={(e) => setModel(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="r-ctx" className="text-xs">
            Context window
          </Label>
          <Input id="r-ctx" inputMode="numeric" value={ctx} onChange={(e) => setCtx(e.target.value)} />
        </div>
        <div className="flex items-center gap-2 pb-2">
          <Switch id="r-tools" checked={tools} onCheckedChange={setTools} />
          <Label htmlFor="r-tools" className="text-xs">
            Tools
          </Label>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            const n = Number(ctx);
            const route: ModelRoute = { provider, upstream_model: model.trim(), context_window: n, max_output_tokens: null, supports_tools: tools, supports_vision: false, supports_json_mode: tools };
            if (!route.upstream_model) return setError("Enter the upstream model name.");
            if (!Number.isInteger(n) || n <= 0) return setError("The context window must be a whole number of tokens.");
            if (existing.some((r) => routeId(r) === routeId(route))) return setError("This route is already in the chain.");
            setError(null);
            setModel("");
            onAdd(route);
          }}
        >
          <Plus aria-hidden /> Add
        </Button>
      </div>
      <FormError message={error} />
    </div>
  );
}

function ModelEditor({ model, isNew, onDone }: { model: ModelRecord; isNew: boolean; onDone: () => void }) {
  const qc = useQueryClient();
  const [id, setId] = useState(model.id);
  const [enabled, setEnabled] = useState(model.enabled);
  const [routes, setRoutes] = useState<ModelRoute[]>(model.routes);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(isNew);
  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const dirty = isNew || enabled !== model.enabled || JSON.stringify(routes) !== JSON.stringify(model.routes);
  const save = useMutation({
    mutationFn: () => api<ModelRecord>(`/api/super/models/${id.trim().split("/").map(encodeURIComponent).join("/")}`, { method: "PUT", body: { enabled, routes } }),
    onSuccess: async (m) => {
      toast.success(`${m.id} saved. New requests use this chain.`);
      await qc.invalidateQueries({ queryKey: ["super", "models"] });
      onDone();
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not save the model."),
  });
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    setRoutes((rs) => arrayMove(rs, rs.findIndex((r) => routeId(r) === active.id), rs.findIndex((r) => routeId(r) === over.id)));
  };
  return (
    <Card data-testid={`model-${model.id || "new"}`}>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          {isNew ? (
            <div className="space-y-1">
              <Label htmlFor="m-id">Model id (what clients send)</Label>
              <Input id="m-id" value={id} onChange={(e) => setId(e.target.value)} placeholder="e.g. fast-chat" />
            </div>
          ) : (
            <CardTitle className="font-mono">{model.id}</CardTitle>
          )}
          <CardDescription>Drag routes to change the order: the first is tried first, the rest are fallbacks.</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Switch id={`en-${model.id}`} checked={enabled} onCheckedChange={setEnabled} />
          <Label htmlFor={`en-${model.id}`}>{enabled ? "Enabled" : "Disabled"}</Label>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={routes.map(routeId)} strategy={verticalListSortingStrategy}>
            <ol className="space-y-2" aria-label="Route chain">
              {routes.map((r, i) => (
                <SortableRoute key={routeId(r)} route={r} index={i} canRemove={routes.length > 1} onRemove={() => setRoutes(routes.filter((x) => x !== r))} />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
        {routes.length >= MAX_ROUTES ? null : adding ? (
          <AddRoute existing={routes} onAdd={(r) => setRoutes([...routes, r])} />
        ) : (
          <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(true)}>
            <Plus aria-hidden /> Add route
          </Button>
        )}
        <FormError message={error} />
      </CardContent>
      <CardFooter className="gap-2">
        <Button
          onClick={() => {
            setError(null);
            if (routes.length === 0) return setError("Add at least one route.");
            save.mutate();
          }}
          disabled={!dirty || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        {dirty ? (
          <Button
            variant="ghost"
            onClick={() => {
              setEnabled(model.enabled);
              setRoutes(model.routes);
              onDone();
            }}
          >
            {isNew ? "Cancel" : "Discard changes"}
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  );
}

export function AdminModels() {
  const models = useQuery({ queryKey: ["super", "models"], queryFn: () => api<List<ModelRecord>>("/api/super/models") });
  const [adding, setAdding] = useState(false);
  // Remount editors after a save so they start from the saved state.
  const version = models.dataUpdatedAt;
  return (
    <>
      <PageHeader
        title="Models & routes"
        description="Models clients can request, and the provider routes behind each one. Changes apply to new requests within seconds."
        actions={
          <Button onClick={() => setAdding(true)} disabled={adding}>
            <Plus aria-hidden /> New model
          </Button>
        }
      />
      <div className="space-y-4">
        {adding ? <ModelEditor isNew model={{ id: "", enabled: true, routes: [] }} onDone={() => setAdding(false)} /> : null}
        {models.isError ? (
          <ErrorState error={models.error} retry={() => models.refetch()} />
        ) : models.isPending ? (
          <LoadingRows />
        ) : models.data.data.length === 0 ? (
          <EmptyState title="No models" body="Add a model and at least one route to start serving requests." />
        ) : (
          models.data.data.map((m) => <ModelEditor key={`${m.id}:${version}`} model={m} isNew={false} onDone={() => undefined} />)
        )}
      </div>
    </>
  );
}

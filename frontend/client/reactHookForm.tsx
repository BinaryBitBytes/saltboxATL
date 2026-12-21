"use client";

import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { z } from "zod";
import { NonEmptyStringSchema } from "@/lib/inventory-schema";
import { LIMITS } from "@/lib/validation/limits";
import { utf16Bound } from "@/lib/validation/utf16";
import { createReceivingOrder } from "@/backend/server/serverAction";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { localDateTimeValue, toIsoDateTime } from "@/lib/format";
import { LargeInputConfirm, largeInputPayload } from "@/frontend/client/large-input-confirm";
import { Field, NativeSelect } from "@/frontend/client/field";
import { expectedOrderNumber } from "@/lib/documents/order-number";

export type ExpectedPoPreset = {
  purchaseOrderNumber: string;
  vendor: string;
  carrier: string;
  expectedPalletCount: number;
  jobIdNumber: string | null;
};

const ReceivingFormSchema = z.object({
  poNumber: NonEmptyStringSchema,
  jobIdNumber: utf16Bound(z.string().trim(), {
    max: LIMITS.code,
    maxError: `Must be ${LIMITS.code} characters or fewer.`,
  }),
  poGeneratedAtLocal: z.string().min(1),
  vendor: NonEmptyStringSchema,
  orderNumber: NonEmptyStringSchema,
  carrierInbound: NonEmptyStringSchema,
  receiverName: NonEmptyStringSchema,
  loadPalletCount: z.number().int().min(0),
  receivedAtLocal: z.string().min(1),
  notes: z.string().optional(),
});

type ReceivingFormValues = z.infer<typeof ReceivingFormSchema>;

export default function ReceivingForm({
  defaultReceiverName = "",
  canAssignJobId = false,
  presets = [],
  initial = null,
}: {
  defaultReceiverName?: string;
  canAssignJobId?: boolean;
  presets?: ExpectedPoPreset[];
  initial?: ExpectedPoPreset | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [serverError, setServerError] = useState<string | null>(null);
  const [confirmLargeInput, setConfirmLargeInput] = useState(false);
  const [confirmationQuantity, setConfirmationQuantity] = useState<number | "">("");

  const form = useForm<ReceivingFormValues>({
    resolver: zodResolver(ReceivingFormSchema),
    defaultValues: {
      poNumber: initial?.purchaseOrderNumber ?? "",
      jobIdNumber: canAssignJobId ? (initial?.jobIdNumber ?? "") : "",
      vendor: initial?.vendor ?? "",
      orderNumber: initial
        ? expectedOrderNumber(initial.purchaseOrderNumber)
        : "",
      carrierInbound: initial?.carrier ?? "",
      receiverName: defaultReceiverName,
      loadPalletCount: initial?.expectedPalletCount || 1,
      notes: "",
      receivedAtLocal: localDateTimeValue(),
      poGeneratedAtLocal: localDateTimeValue(),
    },
  });

  const onSubmit = form.handleSubmit((values) => {
    setServerError(null);
    startTransition(async () => {
      const result = await createReceivingOrder({
        poNumber: values.poNumber,
        ...(canAssignJobId ? { jobIdNumber: values.jobIdNumber } : {}),
        vendor: values.vendor,
        orderNumber: values.orderNumber,
        carrierInbound: values.carrierInbound,
        receiverName: values.receiverName,
        loadPalletCount: Number(values.loadPalletCount),
        notes: values.notes,
        receivedAt: toIsoDateTime(values.receivedAtLocal),
        poGeneratedAt: toIsoDateTime(values.poGeneratedAtLocal),
        ...largeInputPayload(
          Number(values.loadPalletCount),
          confirmLargeInput,
          confirmationQuantity,
          LIMITS.largePalletCount,
        ),
      });

      if (!result.ok) {
        setServerError(result.error);
        return;
      }

      router.push(`/receiving/${result.data.id}`);
      router.refresh();
    });
  });

  const errors = form.formState.errors;
  const loadPalletCount = useWatch({
    control: form.control,
    name: "loadPalletCount",
  });

  function applyPreset(purchaseOrderNumber: string) {
    const preset = presets.find(
      (entry) => entry.purchaseOrderNumber === purchaseOrderNumber,
    );
    if (!preset) return;
    form.setValue("poNumber", preset.purchaseOrderNumber, { shouldValidate: true });
    form.setValue("vendor", preset.vendor, { shouldValidate: true });
    form.setValue("carrierInbound", preset.carrier, { shouldValidate: true });
    form.setValue("loadPalletCount", preset.expectedPalletCount || 1, {
      shouldValidate: true,
    });
    form.setValue("orderNumber", expectedOrderNumber(preset.purchaseOrderNumber), {
      shouldValidate: true,
    });
    if (canAssignJobId) {
      form.setValue("jobIdNumber", preset.jobIdNumber ?? "");
    }
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      {presets.length > 0 ? (
        <Field label="Expected PO" htmlFor="expected-po">
          <NativeSelect
            id="expected-po"
            defaultValue={initial?.purchaseOrderNumber ?? ""}
            onChange={(event) => applyPreset(event.target.value)}
          >
            <option value="">Choose an expected PO</option>
            {presets.map((preset) => (
              <option key={preset.purchaseOrderNumber} value={preset.purchaseOrderNumber}>
                {preset.purchaseOrderNumber} · {preset.vendor}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="PO number" htmlFor="poNumber" error={errors.poNumber?.message}>
          <Input id="poNumber" {...form.register("poNumber")} />
        </Field>
        {canAssignJobId ? (
          <Field
            label="Job ID (optional)"
            htmlFor="jobIdNumber"
            error={errors.jobIdNumber?.message}
          >
            <Input
              id="jobIdNumber"
              maxLength={LIMITS.code}
              placeholder="Internal tracking number"
              {...form.register("jobIdNumber")}
            />
          </Field>
        ) : null}
        <Field
          label="PO generated"
          htmlFor="poGeneratedAtLocal"
          error={errors.poGeneratedAtLocal?.message}
        >
          <Input
            id="poGeneratedAtLocal"
            type="datetime-local"
            {...form.register("poGeneratedAtLocal")}
          />
        </Field>
        <Field label="Vendor" htmlFor="vendor" error={errors.vendor?.message}>
          <Input id="vendor" {...form.register("vendor")} />
        </Field>
        <Field
          label="Order number"
          htmlFor="orderNumber"
          error={errors.orderNumber?.message}
        >
          <Input id="orderNumber" {...form.register("orderNumber")} />
        </Field>
        <Field
          label="Inbound carrier"
          htmlFor="carrierInbound"
          error={errors.carrierInbound?.message}
        >
          <Input id="carrierInbound" {...form.register("carrierInbound")} />
        </Field>
        <Field
          label="Receiver name"
          htmlFor="receiverName"
          error={errors.receiverName?.message}
        >
          <Input id="receiverName" {...form.register("receiverName")} />
        </Field>
        <Field
          label="Expected pallet count"
          htmlFor="loadPalletCount"
          error={errors.loadPalletCount?.message}
        >
          <Input
            id="loadPalletCount"
            type="number"
            min={0}
            {...form.register("loadPalletCount", { valueAsNumber: true })}
          />
        </Field>
        <Field
          label="Date received"
          htmlFor="receivedAtLocal"
          error={errors.receivedAtLocal?.message}
        >
          <Input
            id="receivedAtLocal"
            type="datetime-local"
            {...form.register("receivedAtLocal")}
          />
        </Field>
      </div>
      <Field label="Notes" htmlFor="notes" error={errors.notes?.message}>
        <Textarea id="notes" rows={3} {...form.register("notes")} />
      </Field>
      <LargeInputConfirm
        total={Number(loadPalletCount) || 0}
        threshold={LIMITS.largePalletCount}
        label="pallet count"
        confirmed={confirmLargeInput}
        onConfirmedChange={setConfirmLargeInput}
        confirmationQuantity={confirmationQuantity}
        onConfirmationQuantityChange={setConfirmationQuantity}
      />
      {serverError ? (
        <p className="text-xs text-destructive">{serverError}</p>
      ) : null}
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Creating…" : "Start receiving"}
        </Button>
      </div>
    </form>
  );
}

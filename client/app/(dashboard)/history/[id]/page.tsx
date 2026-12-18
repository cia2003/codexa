"use client";

import Link from "next/link";
import Image from "next/image";
import { useParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { apiFetch, apiFetchBlob } from "@/lib/api";
import { getStoredAccessToken } from "@/lib/api/auth";

type HistoryDetail = {
  id: string;
  name: string;
  filename: string;
  saved_at: string | null;
  status: string;
  processing_time_ms: number | null;
  lines: { line_order: number; polygon: number[][] | null; text: string }[];
};

function HistoryDetailContent() {
  const isAuthorized = useRequireAuth();
  const { id } = useParams<{ id: string }>();
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [cropUrls, setCropUrls] = useState<Record<number, string>>({});
  const [areCropsLoaded, setAreCropsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthorized || !id) return;
    let isCurrent = true;
    const objectUrls: string[] = [];
    setCropUrls({});
    setAreCropsLoaded(false);
    async function loadDetail() {
      const token = getStoredAccessToken();
      if (!token) {
        setError("Your session has expired. Please sign in again.");
        setIsLoading(false);
        return;
      }
      try {
        const result = await apiFetch<HistoryDetail>(`/transcription/history/${encodeURIComponent(id)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!isCurrent) return;
        setDetail(result);

        const cropEntries = await Promise.all(result.lines.map(async (line) => {
          if (!line.polygon) return null;
          try {
            const blob = await apiFetchBlob(
              `/transcription/history/${encodeURIComponent(id)}/lines/${line.line_order}/image`,
              { headers: { Authorization: `Bearer ${token}` } },
            );
            const url = URL.createObjectURL(blob);
            objectUrls.push(url);
            return [line.line_order, url] as const;
          } catch {
            return null;
          }
        }));
        if (isCurrent) {
          setCropUrls(Object.fromEntries(cropEntries.filter((entry) => entry !== null)));
          setAreCropsLoaded(true);
        }
      } catch (loadError) {
        if (isCurrent) setError(loadError instanceof Error ? loadError.message : "Could not load this transcription.");
      } finally {
        if (isCurrent) setIsLoading(false);
      }
    }
    void loadDetail();
    return () => {
      isCurrent = false;
      objectUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [id, isAuthorized]);

  if (!isAuthorized) return null;

  return (
    <main className="mx-auto w-full flex-1 px-5 py-[var(--section-padding-y)] min-[1440px]:px-[160px]">
      <div className="mx-auto w-full">
        <Link href="/history" className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-4">
          Back to History
        </Link>
        {isLoading ? (
          <p role="status" className="mt-8 text-sm text-[var(--color-text-muted)]">Loading transcription...</p>
        ) : error ? (
          <p role="alert" className="mt-8 text-sm text-red-800">{error}</p>
        ) : detail ? (
          <>
            <header className="mb-8 mt-6">
              <h1 className="font-[var(--font-heading)] text-[length:var(--text-4xl)] leading-[var(--text-4xl-line-height)] font-semibold tracking-[-0.02em]">
                {detail.name}
              </h1>
              <p className="mt-3 text-sm text-[var(--color-text-muted)]">
                {detail.filename} · {detail.saved_at ? new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(detail.saved_at)) : "Date unavailable"}
              </p>
            </header>
            {detail.processing_time_ms !== null && (
              <p className="mb-4 text-sm text-[var(--color-text-muted)]">
                Processing time: {(detail.processing_time_ms / 1000).toFixed(2)} seconds
              </p>
            )}
            <section aria-label="Saved transcription lines" className="space-y-3">
              {detail.lines.map((line) => (
                <article key={line.line_order} className="rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white/50 p-4">
                  <h2 className="text-sm font-semibold">Line {line.line_order}</h2>
                  {cropUrls[line.line_order] ? (
                    <div className="relative mt-3 h-28 w-full overflow-hidden rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white sm:h-36">
                      <Image
                        src={cropUrls[line.line_order]}
                        alt={`Cropped manuscript image for line ${line.line_order}`}
                        fill
                        unoptimized
                        sizes="(max-width: 768px) 100vw, 900px"
                        className="object-contain"
                      />
                    </div>
                  ) : (
                    <p role={areCropsLoaded ? undefined : "status"} className="mt-3 text-sm text-[var(--color-text-muted)]">
                      {areCropsLoaded ? "Image crop unavailable." : "Loading image crop..."}
                    </p>
                  )}
                  <p className="mt-2 whitespace-pre-wrap text-base">{line.text || "—"}</p>
                </article>
              ))}
            </section>
          </>
        ) : null}
      </div>
    </main>
  );
}

export default function HistoryDetailPage() {
  return (
    <Suspense fallback={<main className="mx-auto w-full flex-1 px-5 py-[var(--section-padding-y)] min-[1440px]:px-[160px]"><p role="status" className="text-sm text-[var(--color-text-muted)]">Loading transcription...</p></main>}>
      <HistoryDetailContent />
    </Suspense>
  );
}

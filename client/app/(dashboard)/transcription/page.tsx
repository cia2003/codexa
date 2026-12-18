"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { getStoredAccessToken, getStoredAuthUser } from "@/lib/api/auth";
import { apiFetch, apiFetchBlob } from "@/lib/api";
import { downloadTranscriptionPdf } from "@/lib/utils/export-transcription-pdf";
import ManualSegmentationEditor, {
  type Point,
  type Segmentation,
} from "@/components/features/manuscript/ManualSegmentationEditor";

type WorkflowStep = "segmentation" | "transcription";

type AIResult = {
  annotated_image: string;
  lines: { line_order: number; polygon: number[][]; confidence: number }[];
  execution_time_ms: number;
};

type TranscriptionLineStatus = "pending" | "processing" | "completed" | "error";

type StoredWorkflow = {
  version: 1;
  width: number;
  height: number;
  segments: Segmentation[];
  transcriptionTexts: Record<string, string>;
  completed: boolean;
};

function isPoint(value: unknown): value is Point {
  if (typeof value !== "object" || value === null) return false;
  const point = value as Record<string, unknown>;
  return typeof point.x === "number" && Number.isFinite(point.x) &&
    typeof point.y === "number" && Number.isFinite(point.y);
}

function isSegmentation(value: unknown): value is Segmentation {
  if (typeof value !== "object" || value === null) return false;
  const segment = value as Record<string, unknown>;
  if (
    segment.confidence !== undefined &&
    (typeof segment.confidence !== "number" ||
      !Number.isFinite(segment.confidence) ||
      segment.confidence < 0 ||
      segment.confidence > 1)
  ) return false;

  if (typeof segment.id !== "string" || !segment.id) return false;
  if (segment.type === "bounding-box") {
    return (
      typeof segment.x === "number" &&
      Number.isFinite(segment.x) &&
      typeof segment.y === "number" &&
      Number.isFinite(segment.y) &&
      typeof segment.width === "number" &&
      Number.isFinite(segment.width) &&
      segment.width > 0 &&
      typeof segment.height === "number" &&
      Number.isFinite(segment.height) &&
      segment.height > 0
    );
  }

  return (
    segment.type === "polygon" &&
    Array.isArray(segment.points) &&
    segment.points.length >= 3 &&
    segment.points.every(isPoint)
  );
}

function isStoredWorkflow(value: unknown): value is StoredWorkflow {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  if (
    !Array.isArray(data.segments) ||
    !data.segments.every(isSegmentation) ||
    new Set(data.segments.map((segment) => segment.id)).size !==
      data.segments.length
  ) {
    return false;
  }

  return (
    data.version === 1 &&
    typeof data.width === "number" &&
    data.width > 0 &&
    typeof data.height === "number" &&
    data.height > 0 &&
    typeof data.transcriptionTexts === "object" &&
    data.transcriptionTexts !== null &&
    !Array.isArray(data.transcriptionTexts) &&
    Object.values(data.transcriptionTexts).every(
      (text) => typeof text === "string",
    ) &&
    typeof data.completed === "boolean"
  );
}

function getSegmentPosition(segment: Segmentation) {
  if (segment.type === "bounding-box") {
    return { top: segment.y, left: segment.x };
  }
  return {
    top: Math.min(...segment.points.map((point) => point.y)),
    left: Math.min(...segment.points.map((point) => point.x)),
  };
}

function getSegmentPolygon(segment: Segmentation) {
  if (segment.type === "polygon") {
    return segment.points.map((point) => [point.x, point.y]);
  }
  return [
    [segment.x, segment.y],
    [segment.x + segment.width, segment.y],
    [segment.x + segment.width, segment.y + segment.height],
    [segment.x, segment.y + segment.height],
  ];
}

function cropSegmentImage(image: HTMLImageElement, segment: Segmentation) {
  const points = getSegmentPolygon(segment).map(([x, y]) => ({
    x: Math.max(0, Math.min(image.naturalWidth, x)),
    y: Math.max(0, Math.min(image.naturalHeight, y)),
  }));
  const left = Math.floor(Math.min(...points.map((point) => point.x)));
  const top = Math.floor(Math.min(...points.map((point) => point.y)));
  const right = Math.ceil(Math.max(...points.map((point) => point.x)));
  const bottom = Math.ceil(Math.max(...points.map((point) => point.y)));
  if (right <= left || bottom <= top) {
    throw new Error("A line region falls outside the manuscript image.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = right - left;
  canvas.height = bottom - top;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare a line image for export.");

  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.beginPath();
  points.forEach((point, index) => {
    const x = point.x - left;
    const y = point.y - top;
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.closePath();
  context.clip();
  context.drawImage(image, -left, -top);
  return canvas.toDataURL("image/png");
}

const buttonClass =
  "inline-flex min-h-[var(--control-min-height)] items-center justify-center rounded-[var(--control-radius)] px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] sm:px-5 sm:text-base";

export default function TranscriptionPage() {
  const isAuthorized = useRequireAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageViewportRef = useRef<HTMLDivElement>(null);
  const transcriptionLineRefs = useRef(new Map<string, HTMLDivElement>());
  const segmentShapeRefs = useRef(new Map<string, SVGElement>());
  const transcriptionAbortRef = useRef<AbortController | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageKey, setImageKey] = useState<string | null>(null);
  const [imageDimensions, setImageDimensions] = useState({ width: 0, height: 0 });
  const [segments, setSegments] = useState<Segmentation[]>([]);
  const [transcriptionTexts, setTranscriptionTexts] = useState<Record<string, string>>({});
  const [step, setStep] = useState<WorkflowStep>("segmentation");
  const [segmentationCompleted, setSegmentationCompleted] = useState(false);
  const [segmentationSaved, setSegmentationSaved] = useState(false);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [hoveredSegmentId, setHoveredSegmentId] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTranslation, setShowTranslation] = useState(false);
  const [aiResult, setAIResult] = useState<AIResult | null>(null);
  const [isAIProcessing, setIsAIProcessing] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [transcriptionStatuses, setTranscriptionStatuses] = useState<Record<string, TranscriptionLineStatus>>({});
  const [isSavingHistory, setIsSavingHistory] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [historyRecordId, setHistoryRecordId] = useState<string | null>(null);
  const [historyTitle, setHistoryTitle] = useState<string | null>(null);
  const [transcriptionDurationMs, setTranscriptionDurationMs] = useState(0);
  const [segmentationDurationMs, setSegmentationDurationMs] = useState(0);
  const [stageElapsedMs, setStageElapsedMs] = useState(0);
  const stageStartedAt = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  useEffect(() => {
    if (!isAuthorized) return;
    const requestedRecordId = new URLSearchParams(window.location.search).get("edit");
    if (!requestedRecordId) return;
    const recordId: string = requestedRecordId;

    let isCurrent = true;
    async function loadSavedPage() {
      const token = getStoredAccessToken();
      if (!token) {
        setError("Your session has expired. Please sign in again.");
        return;
      }

      try {
        const headers = { Authorization: `Bearer ${token}` };
        const detail = await apiFetch<{
          id: string;
          name: string;
          filename: string;
          width: number;
          height: number;
          lines: { line_order: number; polygon: number[][]; text: string }[];
        }>(`/transcription/history/${encodeURIComponent(recordId)}`, { headers });
        const blob = await apiFetchBlob(
          `/transcription/history/${encodeURIComponent(recordId)}/image`,
          { headers },
        );
        if (!isCurrent) return;

        const imageFile = new File([blob], detail.filename, {
          type: blob.type || "image/png",
        });
        const userId = getStoredAuthUser()?.id ?? "anonymous";
        const key = `codexa-manual-segmentation:v1:${encodeURIComponent(userId)}:${encodeURIComponent(imageFile.name)}:${imageFile.size}:${imageFile.lastModified}`;
        const loadedSegments: Segmentation[] = detail.lines.map((line) => {
          if (!Array.isArray(line.polygon) || line.polygon.length < 3) {
            throw new Error("This saved page has no editable line regions.");
          }
          return {
            id: String(line.line_order),
            type: "polygon",
            points: line.polygon.map(([x, y]) => ({ x, y })),
          };
        });

        setImageFile(imageFile);
        setImageUrl(URL.createObjectURL(imageFile));
        setImageKey(key);
        setImageDimensions({ width: detail.width, height: detail.height });
        setSegments(loadedSegments);
        setTranscriptionTexts(Object.fromEntries(
          detail.lines.map((line) => [String(line.line_order), line.text]),
        ));
        setTranscriptionStatuses(Object.fromEntries(
          loadedSegments.map((segment) => [segment.id, "completed"]),
        ) as Record<string, TranscriptionLineStatus>);
        setSegmentationCompleted(loadedSegments.length > 0);
        setSegmentationSaved(true);
        setHistoryRecordId(recordId);
        setHistoryTitle(detail.name);
        setSavedMessage("Editing the saved page.");
      } catch (loadError) {
        if (isCurrent) {
          setError(loadError instanceof Error ? loadError.message : "Could not load this saved page.");
        }
      }
    }

    void loadSavedPage();
    return () => { isCurrent = false; };
  }, [isAuthorized]);

  useEffect(() => () => transcriptionAbortRef.current?.abort(), []);

  useEffect(() => {
    if (!isTranscribing && !isAIProcessing) return;
    const timer = window.setInterval(() => {
      if (stageStartedAt.current !== null) {
        setStageElapsedMs(performance.now() - stageStartedAt.current);
      }
    }, 40);
    return () => window.clearInterval(timer);
  }, [isTranscribing, isAIProcessing]);

  function selectImage(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Choose an image file to continue.");
      return;
    }

    const userId = getStoredAuthUser()?.id ?? "anonymous";
    const key = `codexa-manual-segmentation:v1:${encodeURIComponent(userId)}:${encodeURIComponent(file.name)}:${file.size}:${file.lastModified}`;
    setError(null);
    setAIResult(null);
    setTranscriptionDurationMs(0);
    setSegmentationDurationMs(0);
    setTranscriptionStatuses({});
    setHistoryRecordId(null);
    setHistoryTitle(null);
    setSavedMessage(null);
    setImageDimensions({ width: 0, height: 0 });
    setImageUrl(URL.createObjectURL(file));
    setImageFile(file);
    setImageKey(key);
    setStep("segmentation");
    setSelectedSegmentId(null);

    try {
      const saved = localStorage.getItem(key);
      if (!saved) {
        setSegments([]);
        setTranscriptionTexts({});
        setSegmentationCompleted(false);
        setSegmentationSaved(false);
        return;
      }

      const parsed: unknown = JSON.parse(saved);
      if (!isStoredWorkflow(parsed)) {
        throw new Error("Saved segmentation data is invalid.");
      }

      setSegments(parsed.segments);
      setTranscriptionTexts(parsed.transcriptionTexts);
      setSegmentationCompleted(parsed.completed && parsed.segments.length > 0);
      setSegmentationSaved(true);
      setSavedMessage("Saved segmentation loaded from this browser.");
    } catch (loadError) {
      setSegments([]);
      setTranscriptionTexts({});
      setSegmentationCompleted(false);
      setSegmentationSaved(false);
      setError(
        loadError instanceof Error
          ? `Could not load saved segmentation: ${loadError.message}`
          : "Could not load saved segmentation.",
      );
    }
  }

  function clearImage() {
    setImageUrl(null);
    setImageFile(null);
    setImageKey(null);
    setImageDimensions({ width: 0, height: 0 });
    setSegments([]);
    setTranscriptionTexts({});
    setStep("segmentation");
    setSegmentationCompleted(false);
    setSegmentationSaved(false);
    setSelectedSegmentId(null);
    setSavedMessage(null);
    setError(null);
    setAIResult(null);
    setTranscriptionDurationMs(0);
    setSegmentationDurationMs(0);
    setTranscriptionStatuses({});
    setHistoryRecordId(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function saveWorkflow(
    completed: boolean,
    texts: Record<string, string> = transcriptionTexts,
  ): boolean {
    if (!imageKey || !imageDimensions.width || !imageDimensions.height) {
      setError("Wait for the manuscript image to finish loading before saving.");
      return false;
    }

    const data: StoredWorkflow = {
      version: 1,
      width: imageDimensions.width,
      height: imageDimensions.height,
      segments,
      transcriptionTexts: texts,
      completed,
    };

    try {
      localStorage.setItem(imageKey, JSON.stringify(data));
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? `Could not save segmentation: ${saveError.message}`
          : "Could not save segmentation in this browser.",
      );
      return false;
    }

    setError(null);
    setSegmentationSaved(true);
    setSavedMessage(
      completed
        ? "Segmentation saved and ready for transcription."
        : "Segmentation draft saved in this browser.",
    );
    return true;
  }

  function updateSegments(nextSegments: Segmentation[]) {
    setSegments(nextSegments);
    setTranscriptionTexts((current) => {
      const activeIds = new Set(nextSegments.map((segment) => segment.id));
      return Object.fromEntries(
        Object.entries(current).filter(([id]) => activeIds.has(id)),
      );
    });
    setSegmentationCompleted(false);
    setSegmentationSaved(false);
    setTranscriptionDurationMs(0);
    setTranscriptionStatuses({});
    setHistoryRecordId(null);
    setSelectedSegmentId((current) =>
      current && nextSegments.some((segment) => segment.id === current)
        ? current
        : null,
    );
    setStep("segmentation");
    setSavedMessage(null);
  }

  async function startTranscription() {
    if (segments.length === 0 || !imageFile) return;
    const token = getStoredAccessToken();
    if (!token) {
      setError("Sesi login tidak ditemukan. Silakan login kembali.");
      return;
    }

    const form = new FormData();
    form.append("file", imageFile);
    form.append(
      "segments",
      JSON.stringify(
        segments.map((segment) => ({
          id: segment.id,
          polygon: getSegmentPolygon(segment),
        })),
      ),
    );

    const startedAt = performance.now();
    stageStartedAt.current = startedAt;
    setStageElapsedMs(0);
    setTranscriptionDurationMs(0);
    setTranscriptionStatuses(Object.fromEntries(segments.map((segment) => [segment.id, "pending"])) as Record<string, TranscriptionLineStatus>);
    setIsTranscribing(true);
    setError(null);
    const nextTexts = { ...transcriptionTexts };
    const receivedIds = new Set<string>();
    try {
      const segmentIds = new Set(segments.map((segment) => segment.id));
      const configuredUrl = process.env.NEXT_PUBLIC_API_URL?.trim();
      if (!configuredUrl) throw new Error("NEXT_PUBLIC_API_URL belum dikonfigurasi.");
      const controller = new AbortController();
      transcriptionAbortRef.current = controller;
      const response = await fetch(`${configuredUrl.replace(/\/+$/, "")}/transcription/predict-regions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: controller.signal,
      });
      if (!response.ok) {
        let message = "Transcription failed.";
        try {
          const payload = await response.json() as { message?: string; error?: string };
          message = payload.message ?? payload.error ?? message;
        } catch { /* response body may not be JSON */ }
        throw new Error(message);
      }
      if (!response.body) throw new Error("Streaming response is unavailable.");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let completed = false;
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const event of events) {
          const data = event.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
          if (!data) continue;
          const payload = JSON.parse(data) as { type: string; id?: string; text?: string; error?: string };
          if (payload.type === "start" && payload.id && segmentIds.has(payload.id)) {
            setTranscriptionStatuses((current) => ({ ...current, [payload.id!]: "processing" }));
            setSelectedSegmentId(payload.id);
          } else if (payload.type === "line" && payload.id && segmentIds.has(payload.id) && !receivedIds.has(payload.id)) {
            receivedIds.add(payload.id);
            if (typeof payload.text === "string") {
              nextTexts[payload.id] = payload.text;
              setTranscriptionTexts({ ...nextTexts });
              setTranscriptionStatuses((current) => ({ ...current, [payload.id!]: "completed" }));
            } else {
              setTranscriptionStatuses((current) => ({ ...current, [payload.id!]: "error" }));
            }
          } else if (payload.type === "complete") {
            completed = true;
          }
        }
        if (done) break;
      }
      if (!completed) throw new Error("Transcription stream ended before completion.");
      setTranscriptionDurationMs(performance.now() - startedAt);
      saveWorkflow(true, nextTexts);
      setTranscriptionTexts(nextTexts);
      setSegmentationCompleted(true);
      setStep("transcription");
      setSelectedSegmentId((current) =>
        current && segments.some((segment) => segment.id === current)
          ? current
          : orderedSegments[0]?.id ?? null,
      );
    } catch (processingError) {
      setTranscriptionStatuses((current) => Object.fromEntries(
        Object.entries(current).map(([id, status]) => [
          id,
          status === "pending" || status === "processing" ? "error" : status,
        ]),
      ) as Record<string, TranscriptionLineStatus>);
      if (receivedIds.size > 0) {
        setTranscriptionTexts(nextTexts);
        saveWorkflow(true, nextTexts);
        setSegmentationCompleted(true);
        setStep("transcription");
      } else {
        setSegmentationCompleted(true);
        setStep("transcription");
      }
      setError(
        processingError instanceof Error
          ? processingError.message
          : "Transcription failed.",
      );
    } finally {
      transcriptionAbortRef.current = null;
      setTranscriptionDurationMs(performance.now() - startedAt);
      stageStartedAt.current = null;
      setIsTranscribing(false);
    }
  }

  async function runAIProcessing() {
    if (!imageFile) return;
    const token = getStoredAccessToken();
    if (!token) {
      setError("Sesi login tidak ditemukan. Silakan login kembali.");
      return;
    }
    const form = new FormData();
    form.append("file", imageFile);
    setIsAIProcessing(true);
    const startedAt = performance.now();
    stageStartedAt.current = startedAt;
    setStageElapsedMs(0);
    setError(null);
    setAIResult(null);
    setSegmentationDurationMs(0);
    try {
      const result = await apiFetch<AIResult>("/manuscripts/ai-process", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (
        typeof result.execution_time_ms !== "number" ||
        !Number.isFinite(result.execution_time_ms) ||
        result.execution_time_ms < 0
      ) {
        throw new Error("AI returned an invalid segmentation execution time.");
      }
      const aiSegments = result.lines.map((line) => {
        if (
          typeof line.confidence !== "number" ||
          !Number.isFinite(line.confidence) ||
          line.confidence < 0 ||
          line.confidence > 1
        ) {
          throw new Error("AI returned an invalid segmentation confidence.");
        }
        const points = line.polygon.map((point) => ({
          x: point[0],
          y: point[1],
        }));
        if (
          points.length < 3 ||
          points.some(
            (point) =>
              !Number.isFinite(point.x) || !Number.isFinite(point.y),
          )
        ) {
          throw new Error("AI returned an invalid line region.");
        }
        return {
          id: `ai-line-${line.line_order}`,
          type: "polygon" as const,
          points,
          confidence: line.confidence,
        };
      });
      if (aiSegments.length === 0) {
        throw new Error("AI did not detect any line regions in this image.");
      }

      updateSegments(aiSegments);
      setAIResult(result);
    } catch (processingError) {
      setError(processingError instanceof Error ? processingError.message : "AI processing failed.");
    } finally {
      setSegmentationDurationMs(performance.now() - startedAt);
      stageStartedAt.current = null;
      setIsAIProcessing(false);
    }
  }

  async function saveToHistory() {
    if (!imageFile || !segmentationCompleted || isSavingHistory) return;
    const token = getStoredAccessToken();
    if (!token) {
      setError("Sesi login tidak ditemukan. Silakan login kembali.");
      return;
    }

    setIsSavingHistory(true);
    setError(null);
    try {
      if (historyRecordId) {
        await apiFetch<{ id: string }>(`/transcription/history/${encodeURIComponent(historyRecordId)}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: historyTitle || imageFile.name,
            lines: orderedSegments.map((segment, index) => ({
              line_order: index + 1,
              polygon: getSegmentPolygon(segment),
              text: transcriptionTexts[segment.id] ?? "",
            })),
          }),
        });
        setSavedMessage("Changes saved to History.");
      } else {
        const form = new FormData();
        form.append("file", imageFile);
        form.append("title", imageFile.name);
        form.append("processing_time_ms", String(Math.round(segmentationDurationMs + transcriptionDurationMs)));
        form.append("segments", JSON.stringify(orderedSegments.map((segment) => ({
          id: segment.id,
          polygon: getSegmentPolygon(segment),
        }))));
        form.append("lines", JSON.stringify(orderedSegments.map((segment) => ({
          id: segment.id,
          text: transcriptionTexts[segment.id] ?? "",
        }))));
        const saved = await apiFetch<{ id: string }>("/transcription/history", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        });
        setHistoryRecordId(saved.id);
        setHistoryTitle(imageFile.name);
        setSavedMessage("Transcription saved to History.");
      }
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save transcription to History.");
    } finally {
      setIsSavingHistory(false);
    }
  }

  async function exportPdf() {
    if (!imageFile || !imageUrl || !segments.length || isExportingPdf) return;
    setIsExportingPdf(true);
    setError(null);
    try {
      const sourceImage = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new window.Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("Could not load the manuscript image for export."));
        image.src = imageUrl;
      });
      await downloadTranscriptionPdf({
        title: imageFile.name,
        fullPageImage: imageFile,
        lines: orderedSegments.map((segment, index) => ({
          lineNumber: index + 1,
          image: cropSegmentImage(sourceImage, segment),
          text: transcriptionTexts[segment.id] ?? "",
        })),
      });
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Could not export this page as a PDF.");
    } finally {
      setIsExportingPdf(false);
    }
  }

  function updateTranscription(id: string, value: string) {
    setTranscriptionTexts((current) => ({ ...current, [id]: value }));
    setSavedMessage(null);
  }

  function selectSegment(id: string, source: "image" | "transcription") {
    setSelectedSegmentId(id);
    if (source === "image") {
      requestAnimationFrame(() => {
        transcriptionLineRefs.current
          .get(id)
          ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      return;
    }

    const segment = segments.find((item) => item.id === id);
    const viewport = imageViewportRef.current;
    const shape = segmentShapeRefs.current.get(id);
    if (!segment || !viewport || !shape) return;

    const viewportBounds = viewport.getBoundingClientRect();
    const shapeBounds = shape.getBoundingClientRect();
    const imageY =
      viewport.scrollTop +
      shapeBounds.top -
      viewportBounds.top +
      shapeBounds.height / 2;
    viewport.scrollTo({
      top: Math.max(0, imageY - viewport.clientHeight / 2),
      behavior: "smooth",
    });
  }

  if (!isAuthorized) return null;

  const orderedSegments = [...segments].sort((a, b) => {
    const aPosition = getSegmentPosition(a);
    const bPosition = getSegmentPosition(b);
    return (
      aPosition.top - bPosition.top ||
      aPosition.left - bPosition.left ||
      a.id.localeCompare(b.id)
    );
  });

  return (
    <main className="mx-auto w-full flex-1 px-5 py-[var(--section-padding-y)] min-[1440px]:px-[160px]">
      <div className="mx-auto w-full">
        <header className="mb-8">
          <h1 className="font-[var(--font-heading)] text-[length:var(--text-4xl)] leading-[var(--text-4xl-line-height)] font-semibold tracking-[-0.02em]">
            Transcribe a Manuscript
          </h1>
          <p className="mt-4 text-lg leading-[var(--text-lg-line-height)] text-[var(--color-text-muted)]">
            Add a photo of one page and review the result.
          </p>
        </header>

        <nav aria-label="Transcription workflow" className="mb-8">
          <ol className="grid grid-cols-2 gap-3">
            {(["segmentation", "transcription"] as const).map((workflowStep, index) => {
              const isCurrent = step === workflowStep;
              const isComplete = workflowStep === "segmentation" && segmentationCompleted;
              const isLocked = workflowStep === "transcription" && !segmentationCompleted;
              const status = isCurrent
                ? "Active"
                : isComplete
                  ? "Completed"
                  : "Upcoming";
              return (
                <li key={workflowStep}>
                  <button
                    type="button"
                    aria-current={isCurrent ? "step" : undefined}
                    disabled={isLocked}
                    onClick={() => {
                      if (workflowStep === "segmentation") setStep("segmentation");
                      else if (segmentationCompleted) {
                        setStep("transcription");
                        setSelectedSegmentId(
                          (current) => current ?? orderedSegments[0]?.id ?? null,
                        );
                      }
                    }}
                    className={`flex min-h-[72px] w-full items-center gap-3 rounded-[var(--control-radius)] border p-3 text-left transition-colors sm:p-4 ${
                      isCurrent
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5"
                        : isComplete
                          ? "border-[var(--color-primary)]/40 bg-white/50"
                          : "border-[var(--color-border)] bg-white/30"
                    } ${isLocked ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
                  >
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                        isCurrent || isComplete
                          ? "bg-[var(--color-primary)] text-white"
                          : "bg-[var(--color-border)] text-[var(--color-text-muted)]"
                      }`}
                    >
                      {isComplete ? "✓" : index + 1}
                    </span>
                    <span>
                      <span className="block font-semibold">
                        {index === 0 ? "Segmentation" : "Transcription"}
                      </span>
                      <span className="text-sm text-[var(--color-text-muted)]">{status}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="grid grid-cols-1 gap-4 min-[768px]:grid-cols-2 min-[768px]:gap-6">
          <section
            aria-labelledby="upload-heading"
            className="flex h-[595px] min-h-0 flex-col overflow-hidden rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white/50 p-4 sm:p-6"
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <h2
                  id="upload-heading"
                  className="font-[var(--font-heading)] text-[length:var(--text-2xl)] leading-[var(--text-2xl-line-height)] font-semibold tracking-[-0.01em]"
                >
                  Segmentation
                </h2>
                <button
                  type="button"
                  onClick={runAIProcessing}
                  disabled={
                    isAIProcessing ||
                    isTranscribing ||
                    !imageFile ||
                    !imageDimensions.width ||
                    !imageDimensions.height
                  }
                  className={`${buttonClass} border border-[var(--color-primary)] bg-white text-[var(--color-primary)] hover:bg-[var(--color-primary)]/5 disabled:cursor-not-allowed disabled:opacity-50`}
                >
                  {isAIProcessing ? "Segmenting…" : "Start Segmentation"}
                </button>
              </div>
              {imageUrl && (
                <button
                  type="button"
                  onClick={clearImage}
                  disabled={isTranscribing}
                  aria-label="Remove uploaded page"
                  title="Remove uploaded page"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full text-[var(--color-text)] transition-colors hover:bg-black/[.05] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
                >
                  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="h-5 w-5">
                    <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
                  </svg>
                </button>
              )}
            </div>
            {(aiResult || isAIProcessing || segmentationDurationMs > 0) && (
              <p
                role="status"
                className="mb-3 text-sm text-[var(--color-text-muted)]"
              >
                {isAIProcessing ? "Segmenting... " : "Segmentation time: "}
                {((isAIProcessing ? stageElapsedMs : segmentationDurationMs) / 1000).toFixed(2)} seconds
              </p>
            )}
            <div
              ref={imageViewportRef}
              onDragEnter={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragOver={(event) => event.preventDefault()}
              onDragLeave={(event) => {
                if (event.target === event.currentTarget) setIsDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setIsDragging(false);
                selectImage(event.dataTransfer.files[0]);
              }}
              className={`relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto rounded-[var(--control-radius)] border-2 border-dashed text-center transition-colors ${
                imageUrl ? "p-0" : "flex flex-col items-center justify-center p-6"
              } ${
                isDragging
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5"
                  : "border-[var(--color-border)] bg-[var(--color-background)]"
              }`}
            >
              {imageUrl ? (
                <div className="relative w-full">
                  <Image
                    src={imageUrl}
                    alt={`Preview of ${imageFile?.name ?? "uploaded manuscript"}`}
                    width={imageDimensions.width || 1200}
                    height={imageDimensions.height || 1600}
                    unoptimized
                    onLoad={(event) =>
                      setImageDimensions({
                        width: event.currentTarget.naturalWidth,
                        height: event.currentTarget.naturalHeight,
                      })
                    }
                    className="block h-auto w-full"
                  />
                  {(step === "transcription" || isTranscribing) &&
                    imageDimensions.width > 0 &&
                    imageDimensions.height > 0 && (
                      <svg
                        viewBox={`0 0 ${imageDimensions.width} ${imageDimensions.height}`}
                        preserveAspectRatio="none"
                        role="group"
                        aria-label="Manuscript segmentation overlays"
                        className="absolute inset-0 h-full w-full"
                      >
                        {orderedSegments.map((segment, index) => {
                          const active = selectedSegmentId === segment.id || hoveredSegmentId === segment.id;
                          const stroke = active ? "#b8893b" : "#4f7a2e";
                          const lineNumber = index + 1;
                          const onSelect = () =>
                            selectSegment(segment.id, "image");
                          const onKeyDown = (
                            event: React.KeyboardEvent<SVGGElement>,
                          ) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onSelect();
                            }
                          };

                          return (
                            <g
                              key={segment.id}
                              role="button"
                              tabIndex={0}
                              aria-label={`Select line ${lineNumber}, segment ${segment.id}`}
                              aria-pressed={active}
                              data-segment-id={segment.id}
                              onClick={onSelect}
                              onKeyDown={onKeyDown}
                              className="cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-[var(--color-accent-htr)]"
                            >
                              {segment.type === "polygon" ? (
                                <polygon
                                  ref={(element) => {
                                    if (element) {
                                      segmentShapeRefs.current.set(
                                        segment.id,
                                        element,
                                      );
                                    } else {
                                      segmentShapeRefs.current.delete(
                                        segment.id,
                                      );
                                    }
                                  }}
                                  points={segment.points
                                    .map((point) => `${point.x},${point.y}`)
                                    .join(" ")}
                                  fill={
                                    active
                                      ? "rgba(184,137,59,.28)"
                                      : "rgba(79,122,46,.14)"
                                  }
                                  stroke={stroke}
                                  strokeWidth={1}
                                  vectorEffect="non-scaling-stroke"
                                  strokeLinejoin="round"
                                />
                              ) : (
                                <rect
                                  ref={(element) => {
                                    if (element) {
                                      segmentShapeRefs.current.set(
                                        segment.id,
                                        element,
                                      );
                                    } else {
                                      segmentShapeRefs.current.delete(
                                        segment.id,
                                      );
                                    }
                                  }}
                                  x={segment.x}
                                  y={segment.y}
                                  width={segment.width}
                                  height={segment.height}
                                  fill={
                                    active
                                      ? "rgba(184,137,59,.28)"
                                      : "rgba(79,122,46,.14)"
                                  }
                                  stroke={stroke}
                                  strokeWidth={1}
                                  vectorEffect="non-scaling-stroke"
                                />
                              )}
                              {(() => {
                                const position = getSegmentPosition(segment);
                                return (
                                  <text
                                    x={position.left}
                                    y={Math.max(14, position.top - 5)}
                                    fill="white"
                                    stroke={stroke}
                                    strokeWidth={16}
                                    paintOrder="stroke"
                                    fontSize={24}
                                    fontWeight="600"
                                    pointerEvents="none"
                                  >
                                    {lineNumber}
                                  </text>
                                );
                              })()}
                            </g>
                          );
                        })}
                      </svg>
                    )}
                </div>
              ) : (
                <>
                  <svg aria-hidden="true" viewBox="0 0 48 48" fill="none" className="mb-4 h-12 w-12 text-[var(--color-primary)]">
                    <path d="M24 31V11m0 0-7 7m7-7 7 7M11 29v7a3 3 0 0 0 3 3h20a3 3 0 0 0 3-3v-7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                  </svg>
                  <p className="font-medium">Drag a photo here</p>
                  <p className="mt-2 text-sm text-[var(--color-text-muted)]">or</p>
                  <label htmlFor="manuscript-file-input" className="sr-only">
                    Choose a manuscript image
                  </label>
                  <input
                    ref={fileInputRef}
                    id="manuscript-file-input"
                    type="file"
                    accept="image/*"
                    className="sr-only"
                    onChange={(event) => {
                      selectImage(event.target.files?.[0]);
                      event.currentTarget.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="mt-3 inline-flex min-h-[var(--control-min-height)] items-center justify-center rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white px-5 py-3 text-base font-medium text-[var(--color-text)] transition-colors hover:bg-black/[.03] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
                  >
                    Choose File
                  </button>
                  <p className="mt-3 text-sm text-[var(--color-text-muted)]">
                    JPG, PNG, or another image format
                  </p>
                </>
              )}
            </div>
          </section>

          <section
            aria-labelledby="transcriptions-heading"
            className="flex h-[595px] min-h-0 flex-col overflow-hidden rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white/50 p-4 sm:p-6"
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2
                id="transcriptions-heading"
                className="font-[var(--font-heading)] text-[length:var(--text-2xl)] leading-[var(--text-2xl-line-height)] font-semibold tracking-[-0.01em]"
              >
                Transcription
              </h2>
            </div>
            <div role="status" aria-live="polite" className="mb-4 space-y-1 text-sm text-[var(--color-text-muted)]">
              {(transcriptionDurationMs > 0 || isTranscribing) && (
                <p>{isTranscribing ? "Transcribing..." : "Transcription"}: {((isTranscribing ? stageElapsedMs : transcriptionDurationMs) / 1000).toFixed(2)} seconds</p>
              )}
              {(segmentationDurationMs > 0 || transcriptionDurationMs > 0 || isAIProcessing || isTranscribing) && (
                <p>Total processing time: {((segmentationDurationMs + transcriptionDurationMs + (isAIProcessing ? stageElapsedMs : 0) + (isTranscribing ? stageElapsedMs : 0)) / 1000).toFixed(2)} seconds</p>
              )}
            </div>
            {step === "segmentation" && !isTranscribing && !Object.values(transcriptionStatuses).includes("error") ? (
              <div className="flex flex-1 items-center justify-center py-8 text-center">
                <p className="max-w-sm text-base leading-6 text-[var(--color-text-muted)]">
                  Save the line regions, then start transcription to open the linked workspace.
                </p>
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
                <p className="text-sm leading-5 text-[var(--color-text-muted)]">
                  Enter the transcription for each region. Lines are ordered from top to bottom, then left to right.
                </p>
                {orderedSegments.map((segment, index) => (
                  <div
                    key={segment.id}
                    ref={(element) => {
                      if (element) {
                        transcriptionLineRefs.current.set(segment.id, element);
                      } else {
                        transcriptionLineRefs.current.delete(segment.id);
                      }
                    }}
                    data-segment-id={segment.id}
                    onMouseEnter={() => setHoveredSegmentId(segment.id)}
                    onMouseLeave={() => setHoveredSegmentId(null)}
                    onClick={(event) => {
                      if (!(event.target instanceof HTMLTextAreaElement)) {
                        selectSegment(segment.id, "transcription");
                      }
                    }}
                    className={`rounded-[var(--control-radius)] border p-3 transition-colors ${
                      selectedSegmentId === segment.id || hoveredSegmentId === segment.id
                        ? "border-[var(--color-accent-htr)] bg-[var(--color-accent-htr)]/10 ring-1 ring-[var(--color-accent-htr)]"
                        : "border-[var(--color-border)] bg-white/70"
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={selectedSegmentId === segment.id}
                      aria-label={`Select line ${index + 1}, segment ${segment.id}`}
                      className="mb-2 flex w-full items-center justify-between gap-2 text-left text-sm font-semibold"
                    >
                      <span>
                        Line {index + 1}{" "}
                        <span className="font-normal text-[var(--color-text-muted)]">
                          ({segment.type === "polygon" ? "Polygon" : "Bounding box"})
                        </span>
                      </span>
                      <span
                        className="shrink-0 font-mono text-xs text-[var(--color-text-muted)]"
                        title={segment.id}
                      >
                        {segment.id.slice(0, 8)}
                      </span>
                    </button>
                    {(isTranscribing || transcriptionStatuses[segment.id] === "error") && (
                      <p className={`mb-2 text-xs ${transcriptionStatuses[segment.id] === "error" ? "text-red-700" : "text-[var(--color-text-muted)]"}`} role="status">
                        {transcriptionStatuses[segment.id] === "processing" ? "Transcribing…" :
                          transcriptionStatuses[segment.id] === "completed" ? "Transcribed" :
                            transcriptionStatuses[segment.id] === "error" ? "Transcription failed for this line" : "Waiting"}
                      </p>
                    )}
                    <label htmlFor={`transcription-${segment.id}`} className="sr-only">
                      Transcription for line {index + 1}
                    </label>
                    <textarea
                      id={`transcription-${segment.id}`}
                      value={transcriptionTexts[segment.id] ?? ""}
                      onFocus={() => selectSegment(segment.id, "transcription")}
                      onChange={(event) => updateTranscription(segment.id, event.target.value)}
                      disabled={isTranscribing}
                      rows={2}
                      placeholder="Type the handwritten text for this line"
                      className="w-full resize-y rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white px-3 py-2 text-base text-[var(--color-text)] outline-none focus:border-[var(--color-primary)] focus:ring-2 focus:ring-[var(--color-primary)]/20"
                    />
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => saveWorkflow(true)}
                  className={`${buttonClass} bg-[var(--color-primary)] text-[var(--color-button-text)] hover:bg-[var(--color-primary-hover)]`}
                >
                  Save Transcription
                </button>
              </div>
            )}
          </section>
        </div>

        {error && <p role="alert" className="mt-3 text-sm text-red-800">{error}</p>}
        {savedMessage && (
          <p role="status" className="mt-3 text-sm text-[var(--color-primary)]">
            {savedMessage}
          </p>
        )}

        {imageUrl && step === "segmentation" && aiResult && (
          <>
            {imageDimensions.width > 0 && imageDimensions.height > 0 && imageKey ? (
              <ManualSegmentationEditor
                key={`${imageKey}:${imageUrl}`}
                imageUrl={imageUrl}
                imageName={imageFile?.name ?? "manuscript"}
                width={imageDimensions.width}
                height={imageDimensions.height}
                segments={segments}
                onChange={updateSegments}
                isLocked={isTranscribing}
              />
            ) : null}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
              <p
                role="status"
                className="mr-auto text-sm text-[var(--color-text-muted)]"
              >
                {segmentationSaved
                  ? "Polygon changes saved."
                  : "Unsaved segmentation changes are saved before transcription starts."}
              </p>
              <button
                type="button"
                onClick={() => saveWorkflow(false)}
                disabled={!imageDimensions.width || !imageDimensions.height}
                className={`${buttonClass} border border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03] disabled:cursor-not-allowed disabled:opacity-50`}
              >
                Save Polygon
              </button>
              <button
                type="button"
                onClick={startTranscription}
                disabled={
                  isTranscribing ||
                  segments.length === 0 ||
                  !imageDimensions.width ||
                  !imageDimensions.height
                }
                className={`${buttonClass} bg-[var(--color-primary)] text-[var(--color-button-text)] hover:bg-[var(--color-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50`}
              >
                {isTranscribing ? "Transcribing…" : "Start Transcription"}
              </button>
            </div>
          </>
        )}

        {/* {aiResult && (
          <section aria-label="AI manuscript segmentation result" className="mt-6">
            <div>
              <h2 className="mb-2 text-lg font-semibold">AI segmentation</h2>
              <Image src={aiResult.annotated_image} alt="Manuscript with AI line boxes" width={imageDimensions.width || 1200} height={imageDimensions.height || 1600} unoptimized className="h-auto w-full rounded border border-[var(--color-border)]" />
            </div>
          </section>
        )} */}

        {/* <section
          aria-labelledby="translation-heading"
          className="mt-6 flex flex-col gap-4 rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white/50 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6"
        >
          <div>
            <h2 id="translation-heading" className="font-[var(--font-heading)] text-xl font-semibold">
              English Translation
            </h2>
            <p className="mt-1 text-sm leading-5 text-[var(--color-text-muted)]">
              Optional, shown here with the transcription.
            </p>
            {showTranslation && (
              <p className="mt-3 text-sm text-[var(--color-text-muted)]">
                Translation will appear here with the transcription.
              </p>
            )}
          </div>
          <button
            type="button"
            aria-pressed={showTranslation}
            onClick={() => setShowTranslation((visible) => !visible)}
            className="inline-flex min-h-[var(--control-min-height)] shrink-0 items-center justify-center rounded-[var(--control-radius)] border border-[var(--color-primary)] px-5 py-3 text-base font-medium text-[var(--color-primary)] transition-colors hover:bg-[var(--color-primary)]/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
          >
            {showTranslation ? "Hide Translation" : "Show Translation"}
          </button>
        </section> */}

        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:justify-start">
          <button
            type="button"
            onClick={saveToHistory}
            disabled={!segmentationCompleted || !imageFile || isTranscribing || isSavingHistory}
            className="inline-flex min-h-[var(--control-min-height)] items-center justify-center rounded-[var(--control-radius)] bg-[var(--color-primary)] px-5 py-3 text-base font-medium text-[var(--color-button-text)] transition-colors hover:bg-[var(--color-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSavingHistory ? "Saving..." : historyRecordId ? "Save Changes" : "Save to History"}
          </button>
          {historyRecordId && (
            <Link
              href={`/history/${historyRecordId}`}
              className="inline-flex min-h-[var(--control-min-height)] items-center text-sm font-medium text-[var(--color-primary)] underline underline-offset-4"
            >
              View saved transcription
            </Link>
          )}
          <button
            type="button"
            onClick={() => void exportPdf()}
            disabled={!imageFile || !segments.length || isTranscribing || isExportingPdf}
            className="inline-flex min-h-[var(--control-min-height)] items-center justify-center rounded-[var(--control-radius)] border border-[var(--color-border)] px-5 py-3 text-base font-medium text-[var(--color-text)] transition-colors hover:bg-black/[.03] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExportingPdf ? "Preparing PDF..." : "Export PDF"}
          </button>
        </div>
      </div>
    </main>
  );
}

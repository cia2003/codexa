"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";

export type Point = { x: number; y: number };

export type Segmentation =
  | {
      id: string;
      type: "bounding-box";
      confidence?: number;
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      id: string;
      type: "polygon";
      confidence?: number;
      points: Point[];
    };

type Tool = "select" | "bounding-box" | "polygon";
type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
type Operation =
  | { type: "draw"; start: Point; current: Point }
  | {
      type: "move-box";
      id: string;
      start: Point;
      original: Extract<Segmentation, { type: "bounding-box" }>;
    }
  | {
      type: "resize-box";
      id: string;
      handle: Handle;
      start: Point;
      original: Extract<Segmentation, { type: "bounding-box" }>;
    }
  | {
      type: "move-polygon";
      id: string;
      start: Point;
      original: Extract<Segmentation, { type: "polygon" }>;
    }
  | {
      type: "move-vertex";
      id: string;
      vertex: number;
      start: Point;
      original: Extract<Segmentation, { type: "polygon" }>;
    }
  | {
      type: "scale-polygon";
      id: string;
      start: Point;
      center: Point;
      original: Extract<Segmentation, { type: "polygon" }>;
    }
  | { type: "pan"; start: Point; original: Point };

type Props = {
  imageUrl: string;
  imageName: string;
  width: number;
  height: number;
  segments: Segmentation[];
  onChange: (segments: Segmentation[]) => void;
  onReady?: (replaceSegments: (segments: Segmentation[]) => void) => void;
  isLocked?: boolean;
};

const buttonClass =
  "inline-flex min-h-10 items-center justify-center rounded-[var(--control-radius)] border px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:cursor-not-allowed disabled:opacity-40";

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function getHandlePoints(
  box: Extract<Segmentation, { type: "bounding-box" }>,
): Record<Handle, Point> {
  const middleX = box.x + box.width / 2;
  const middleY = box.y + box.height / 2;
  return {
    nw: { x: box.x, y: box.y },
    n: { x: middleX, y: box.y },
    ne: { x: box.x + box.width, y: box.y },
    e: { x: box.x + box.width, y: middleY },
    se: { x: box.x + box.width, y: box.y + box.height },
    s: { x: middleX, y: box.y + box.height },
    sw: { x: box.x, y: box.y + box.height },
    w: { x: box.x, y: middleY },
  };
}

function getPolygonBounds(points: Point[]) {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

function getConfidenceColor(confidence?: number) {
  if (confidence === undefined) return null;
  if (confidence >= 0.8) return { stroke: "#4f7a2e", fill: "rgba(79,122,46,.14)" };
  if (confidence >= 0.5) return { stroke: "#ca8a04", fill: "rgba(234,179,8,.2)" };
  return { stroke: "#dc2626", fill: "rgba(220,38,38,.16)" };
}

function resizeBox(
  box: Extract<Segmentation, { type: "bounding-box" }>,
  handle: Handle,
  point: Point,
): Segmentation {
  const left = box.x;
  const right = box.x + box.width;
  const top = box.y;
  const bottom = box.y + box.height;
  const changesLeft = handle.includes("w");
  const changesRight = handle.includes("e");
  const changesTop = handle.includes("n");
  const changesBottom = handle.includes("s");
  const nextLeft = changesLeft ? Math.min(point.x, right - 1) : left;
  const nextRight = changesRight ? Math.max(point.x, left + 1) : right;
  const nextTop = changesTop ? Math.min(point.y, bottom - 1) : top;
  const nextBottom = changesBottom ? Math.max(point.y, top + 1) : bottom;

  return {
    ...box,
    x: nextLeft,
    y: nextTop,
    width: nextRight - nextLeft,
    height: nextBottom - nextTop,
  };
}

export default function ManualSegmentationEditor({
  imageUrl,
  imageName,
  width,
  height,
  segments,
  onChange,
  onReady,
  isLocked = false,
}: Props) {
  const segmentsRef = useRef(segments);
  const historyRef = useRef<Segmentation[][]>([segments]);
  const historyIndexRef = useRef(0);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [historyLength, setHistoryLength] = useState(1);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [operationMoved, setOperationMoved] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftPoints, setDraftPoints] = useState<Point[]>([]);
  const [draftBox, setDraftBox] = useState<Operation | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [spaceHeld, setSpaceHeld] = useState(false);

  useEffect(() => {
    if (isLocked) {
      setOperation((current) => current?.type === "pan" ? current : null);
      setDraftBox(null);
      setDraftPoints([]);
    }
  }, [isLocked]);

  useEffect(() => {
    segmentsRef.current = segments;
  }, [segments]);

  function publish(next: Segmentation[]) {
    segmentsRef.current = next;
    onChange(next);
  }

  function commit(next: Segmentation[]) {
    publish(next);
    const history = historyRef.current.slice(0, historyIndexRef.current + 1);
    history.push(next);
    historyRef.current = history;
    setHistoryLength(history.length);
    historyIndexRef.current = history.length - 1;
    setHistoryIndex(history.length - 1);
  }

  useEffect(() => {
    onReady?.((next) => {
      const history = historyRef.current.slice(0, historyIndexRef.current + 1);
      history.push(next);
      historyRef.current = history;
      setHistoryLength(history.length);
      historyIndexRef.current = history.length - 1;
      setHistoryIndex(history.length - 1);
      segmentsRef.current = next;
      onChange(next);
      setSelectedId(null);
    });
  }, [onReady, onChange]);

  function undo() {
    if (isLocked) return;
    if (historyIndexRef.current === 0) return;
    const nextIndex = historyIndexRef.current - 1;
    historyIndexRef.current = nextIndex;
    setHistoryIndex(nextIndex);
    publish(historyRef.current[nextIndex]);
    setSelectedId(null);
  }

  function redo() {
    if (isLocked) return;
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    const nextIndex = historyIndexRef.current + 1;
    historyIndexRef.current = nextIndex;
    setHistoryIndex(nextIndex);
    publish(historyRef.current[nextIndex]);
    setSelectedId(null);
  }

  function removeSelected() {
    if (isLocked) return;
    if (!selectedId) return;
    commit(segmentsRef.current.filter((segment) => segment.id !== selectedId));
    setSelectedId(null);
  }

  function toImagePoint(event: {
    currentTarget: SVGElement;
    clientX: number;
    clientY: number;
  }): Point {
    const target = event.currentTarget;
    const svg =
      target instanceof SVGSVGElement ? target : target.ownerSVGElement;
    const bounds = svg?.getBoundingClientRect();
    if (!bounds) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(width, ((event.clientX - bounds.left) / bounds.width) * width)),
      y: Math.max(0, Math.min(height, ((event.clientY - bounds.top) / bounds.height) * height)),
    };
  }

  function startOperation(event: React.PointerEvent<SVGElement>, operation: Operation) {
    if (isLocked && operation.type !== "pan") return;
    setOperation(operation);
    setOperationMoved(false);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleRootPointerDown(event: React.PointerEvent<SVGSVGElement>) {
    if (isLocked) return;
    if (event.target !== event.currentTarget) return;
    if (tool === "bounding-box") {
      const start = toImagePoint(event);
      startOperation(event, { type: "draw", start, current: start });
      setDraftBox({ type: "draw", start, current: start });
    } else if (tool === "select") {
      setSelectedId(null);
    }
  }

  function handlePointerDownCapture(event: React.PointerEvent<SVGSVGElement>) {
    if (!spaceHeld) return;
    event.preventDefault();
    event.stopPropagation();
    startOperation(event, {
      type: "pan",
      start: { x: event.clientX, y: event.clientY },
      original: pan,
    });
  }

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    if (!operation) return;
    if (isLocked && operation.type !== "pan") return;
    const point = toImagePoint(event);

    if (operation.type === "pan") {
      setOperationMoved(true);
      setPan({
        x: operation.original.x + event.clientX - operation.start.x,
        y: operation.original.y + event.clientY - operation.start.y,
      });
      return;
    }

    if (distance(point, operation.start) > 1) {
      setOperationMoved(true);
    }

    if (operation.type === "draw") {
      const updated = { ...operation, current: point };
      setOperation(updated);
      setDraftBox(updated);
      return;
    }

    const next = segmentsRef.current.map((segment) => {
      if (segment.id !== operation.id) return segment;
      if (operation.type === "move-box" || operation.type === "move-polygon") {
        let dx = point.x - operation.start.x;
        let dy = point.y - operation.start.y;
        if (operation.type === "move-box" && segment.type === "bounding-box") {
          dx = Math.max(
            -operation.original.x,
            Math.min(dx, width - operation.original.x - operation.original.width),
          );
          dy = Math.max(
            -operation.original.y,
            Math.min(dy, height - operation.original.y - operation.original.height),
          );
          return { ...operation.original, x: operation.original.x + dx, y: operation.original.y + dy };
        }
        if (operation.type === "move-polygon" && segment.type === "polygon") {
          const minX = Math.min(...operation.original.points.map((vertex) => vertex.x));
          const maxX = Math.max(...operation.original.points.map((vertex) => vertex.x));
          const minY = Math.min(...operation.original.points.map((vertex) => vertex.y));
          const maxY = Math.max(...operation.original.points.map((vertex) => vertex.y));
          dx = Math.max(-minX, Math.min(dx, width - maxX));
          dy = Math.max(-minY, Math.min(dy, height - maxY));
          return {
            ...operation.original,
            points: operation.original.points.map((vertex) => ({ x: vertex.x + dx, y: vertex.y + dy })),
          };
        }
      } else if (
        operation.type === "resize-box" &&
        segment.type === "bounding-box"
      ) {
        return resizeBox(operation.original, operation.handle, point);
      } else if (
        operation.type === "move-vertex" &&
        segment.type === "polygon"
      ) {
        return {
          ...operation.original,
          points: operation.original.points.map((vertex, index) =>
            index === operation.vertex ? point : vertex,
          ),
        };
      } else if (
        operation.type === "scale-polygon" &&
        segment.type === "polygon"
      ) {
        const startDistance = distance(operation.center, operation.start);
        const requestedScale =
          startDistance > 0
            ? Math.max(0.05, distance(operation.center, point) / startDistance)
            : 1;
        const maximumScale = Math.min(
          ...operation.original.points.flatMap((vertex) => {
            const limits: number[] = [];
            if (vertex.x > operation.center.x) {
              limits.push((width - operation.center.x) / (vertex.x - operation.center.x));
            } else if (vertex.x < operation.center.x) {
              limits.push(operation.center.x / (operation.center.x - vertex.x));
            }
            if (vertex.y > operation.center.y) {
              limits.push((height - operation.center.y) / (vertex.y - operation.center.y));
            } else if (vertex.y < operation.center.y) {
              limits.push(operation.center.y / (operation.center.y - vertex.y));
            }
            return limits;
          }),
        );
        const scale = Math.min(requestedScale, maximumScale);
        return {
          ...operation.original,
          points: operation.original.points.map((vertex) => ({
            x: operation.center.x + (vertex.x - operation.center.x) * scale,
            y: operation.center.y + (vertex.y - operation.center.y) * scale,
          })),
        };
      }
      return segment;
    });
    publish(next);
  }

  function handlePointerUp(event: React.PointerEvent<SVGSVGElement>) {
    if (!operation) return;
    if (isLocked && operation.type !== "pan") {
      setOperation(null);
      setDraftBox(null);
      return;
    }
    setOperation(null);

    if (operation.type === "draw") {
      const point = operation.current;
      const x = Math.min(operation.start.x, point.x);
      const y = Math.min(operation.start.y, point.y);
      const boxWidth = Math.abs(point.x - operation.start.x);
      const boxHeight = Math.abs(point.y - operation.start.y);
      if (boxWidth >= 2 && boxHeight >= 2) {
        const box: Segmentation = {
          id: crypto.randomUUID(),
          type: "bounding-box",
          x,
          y,
          width: boxWidth,
          height: boxHeight,
        };
        commit([...segmentsRef.current, box]);
        setSelectedId(box.id);
      }
      setDraftBox(null);
    } else if (
      operation.type === "move-box" ||
      operation.type === "resize-box" ||
      operation.type === "move-polygon" ||
      operation.type === "move-vertex" ||
      operation.type === "scale-polygon"
    ) {
      if (operationMoved) commit(segmentsRef.current);
    } else if (operation.type === "pan" && !operationMoved) {
      setPan(operation.original);
    }

    if (
      event.target instanceof SVGElement &&
      event.target.hasPointerCapture(event.pointerId)
    ) {
      event.target.releasePointerCapture(event.pointerId);
    }
  }

  function addPolygonPoint(event: React.MouseEvent<SVGSVGElement>) {
    if (isLocked) return;
    if (tool !== "polygon" || event.target !== event.currentTarget) return;
    const point = toImagePoint(event);
    setDraftPoints((points) => [...points, point]);
  }

  function finishPolygon() {
    if (isLocked) return;
    if (draftPoints.length < 3) return;
    const polygon: Segmentation = {
      id: crypto.randomUUID(),
      type: "polygon",
      points: draftPoints,
    };
    commit([...segmentsRef.current, polygon]);
    setSelectedId(polygon.id);
    setDraftPoints([]);
    setTool("select");
  }

  function beginBoxMove(event: React.PointerEvent<SVGElement>, box: Segmentation) {
    if (isLocked || tool !== "select" || box.type !== "bounding-box") return;
    event.stopPropagation();
    setSelectedId(box.id);
    startOperation(event, {
      type: "move-box",
      id: box.id,
      start: toImagePoint(event),
      original: box,
    });
  }

  function beginPolygonMove(event: React.PointerEvent<SVGElement>, polygon: Segmentation) {
    if (isLocked || tool !== "select" || polygon.type !== "polygon") return;
    event.stopPropagation();
    setSelectedId(polygon.id);
    startOperation(event, {
      type: "move-polygon",
      id: polygon.id,
      start: toImagePoint(event),
      original: polygon,
    });
  }

  function beginVertexMove(
    event: React.PointerEvent<SVGElement>,
    polygon: Extract<Segmentation, { type: "polygon" }>,
    vertex: number,
  ) {
    if (isLocked) return;
    event.stopPropagation();
    setSelectedId(polygon.id);
    startOperation(event, {
      type: "move-vertex",
      id: polygon.id,
      vertex,
      start: polygon.points[vertex],
      original: polygon,
    });
  }

  function beginPolygonScale(
    event: React.PointerEvent<SVGElement>,
    polygon: Extract<Segmentation, { type: "polygon" }>,
  ) {
    if (isLocked || tool !== "select") return;
    event.stopPropagation();
    const bounds = getPolygonBounds(polygon.points);
    const start = {
      x: bounds.right + (bounds.right + handleSize <= width ? handleSize : -handleSize),
      y: bounds.bottom + (bounds.bottom + handleSize <= height ? handleSize : -handleSize),
    };
    setSelectedId(polygon.id);
    startOperation(event, {
      type: "scale-polygon",
      id: polygon.id,
      start,
      center: {
        x: (bounds.left + bounds.right) / 2,
        y: (bounds.top + bounds.bottom) / 2,
      },
      original: polygon,
    });
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const isTyping =
        target?.isContentEditable ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement;

      if (event.code === "Space" && !isTyping) {
        event.preventDefault();
        setSpaceHeld(true);
      }

      if (isLocked || isTyping) return;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "y"
      ) {
        event.preventDefault();
        redo();
      } else if (event.key === "Escape") {
        setDraftPoints([]);
        setDraftBox(null);
        setOperation(null);
      } else if (
        (event.key === "Delete" || event.key === "Backspace") &&
        selectedId
      ) {
        event.preventDefault();
        removeSelected();
      }
    }

    function onKeyUp(event: KeyboardEvent) {
      if (event.code === "Space") setSpaceHeld(false);
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  });

  const cursor = operation?.type === "pan"
    ? "cursor-grabbing"
    : spaceHeld
      ? "cursor-grab"
    : tool === "bounding-box"
      ? "cursor-crosshair"
      : tool === "polygon"
        ? "cursor-crosshair"
        : "cursor-default";

  const selected = segments.find((segment) => segment.id === selectedId);
  const selectedBox =
    selected?.type === "bounding-box" ? selected : undefined;
  const handleSize = Math.max(10, Math.min(width, height) * 0.012);
  const selectedPolygonBounds =
    selected?.type === "polygon" ? getPolygonBounds(selected.points) : null;
  const selectedPolygonScaleHandle = selectedPolygonBounds
    ? {
        x:
          selectedPolygonBounds.right +
          (selectedPolygonBounds.right + handleSize <= width ? handleSize : -handleSize),
        y:
          selectedPolygonBounds.bottom +
          (selectedPolygonBounds.bottom + handleSize <= height ? handleSize : -handleSize),
      }
    : null;

  return (
    <section
      aria-labelledby="segmentation-editor-heading"
      className="mt-6 rounded-[var(--control-radius)] border border-[var(--color-border)] bg-white/50 p-4 sm:p-6"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2
            id="segmentation-editor-heading"
            className="font-[var(--font-heading)] text-[length:var(--text-2xl)] leading-[var(--text-2xl-line-height)] font-semibold tracking-[-0.01em]"
          >
            Manual segmentation
          </h2>
          <p className="mt-1 text-sm text-[var(--color-text-muted)]">
            Draw one region for each handwritten line in {imageName}.
          </p>
        </div>
        <span className="rounded-full bg-[var(--color-primary)]/10 px-3 py-1 text-sm font-medium text-[var(--color-primary)]">
          {segments.length} {segments.length === 1 ? "line" : "lines"}
        </span>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2" role="toolbar" aria-label="Segmentation tools">
        <button
          type="button"
          aria-pressed={tool === "select"}
          onClick={() => setTool("select")}
          disabled={isLocked}
          className={`${buttonClass} ${tool === "select" ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]"}`}
        >
          Select
        </button>
        <button
          type="button"
          aria-pressed={tool === "bounding-box"}
          onClick={() => {
            setDraftPoints([]);
            setTool("bounding-box");
          }}
          disabled={isLocked}
          className={`${buttonClass} ${tool === "bounding-box" ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]"}`}
        >
          Add Bounding Box
        </button>
        <button
          type="button"
          aria-pressed={tool === "polygon"}
          onClick={() => {
            setDraftPoints([]);
            setTool("polygon");
          }}
          disabled={isLocked}
          className={`${buttonClass} ${tool === "polygon" ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]"}`}
        >
          Add Polygon
        </button>
        {tool === "polygon" && (
          <button
            type="button"
            onClick={finishPolygon}
            disabled={isLocked || draftPoints.length < 3}
            className={`${buttonClass} border-[var(--color-primary)] bg-white text-[var(--color-primary)] hover:bg-[var(--color-primary)]/5`}
          >
            Finish Polygon
          </button>
        )}
        <span className="hidden h-8 border-l border-[var(--color-border)] sm:block" />
        <button
          type="button"
          onClick={removeSelected}
          disabled={isLocked || !selectedId}
          className={`${buttonClass} border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]`}
        >
          Delete
        </button>
        <button
          type="button"
          onClick={undo}
          disabled={isLocked || historyIndex === 0}
          className={`${buttonClass} border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]`}
        >
          Undo
        </button>
        <button
          type="button"
          onClick={redo}
          disabled={isLocked || historyIndex >= historyLength - 1}
          className={`${buttonClass} border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]`}
        >
          Redo
        </button>
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[var(--color-text-muted)]" aria-live="polite">
          {tool === "bounding-box"
            ? "Click and drag across a line to draw a box."
            : tool === "polygon"
              ? "Click to add vertices, then double-click or finish the polygon."
              : "Select and drag a region or its handles. Hold Space and drag to pan."}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => setZoom((value) => Math.max(1, Number((value - 0.25).toFixed(2))))}
            disabled={zoom <= 1}
            className={`${buttonClass} min-w-10 border-[var(--color-border)] bg-white px-2 text-lg`}
          >
            −
          </button>
          <span className="min-w-12 text-center text-sm tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => setZoom((value) => Math.min(4, Number((value + 0.25).toFixed(2))))}
            disabled={zoom >= 4}
            className={`${buttonClass} min-w-10 border-[var(--color-border)] bg-white px-2 text-lg`}
          >
            +
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            disabled={zoom === 1 && pan.x === 0 && pan.y === 0}
            className={`${buttonClass} border-[var(--color-border)] bg-white text-[var(--color-text)] hover:bg-black/[.03]`}
          >
            Reset view
          </button>
        </div>
      </div>

      <div className="overflow-auto rounded-[var(--control-radius)] border border-[var(--color-border)] bg-black/[.03]">
        <div className="relative mx-auto w-full overflow-hidden">
          <div
            className="relative w-full origin-center transition-transform duration-100"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            <Image
              src={imageUrl}
              alt={`Manuscript segmentation canvas for ${imageName}`}
              width={width}
              height={height}
              unoptimized
              draggable={false}
              className="block h-auto w-full select-none"
            />
            <svg
              viewBox={`0 0 ${width} ${height}`}
              preserveAspectRatio="none"
              role="application"
              aria-label="Manuscript segmentation canvas"
              className={`absolute inset-0 h-full w-full touch-none select-none ${cursor}`}
              onPointerDownCapture={handlePointerDownCapture}
              onPointerDown={handleRootPointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onClick={addPolygonPoint}
              onDoubleClick={(event) => {
                if (tool === "polygon" && event.target === event.currentTarget) {
                  event.preventDefault();
                  finishPolygon();
                }
              }}
            >
              {segments.map((segment, index) => {
                const active = segment.id === selectedId;
                const confidenceColor = getConfidenceColor(segment.confidence);
                const stroke = confidenceColor?.stroke ?? (active ? "#b8893b" : "#4f7a2e");
                const fill = confidenceColor?.fill ?? (active ? "rgba(184,137,59,.18)" : "rgba(79,122,46,.12)");
                return (
                  <g key={segment.id}>
                    {segment.confidence !== undefined && (
                      <title>
                        {segment.confidence < 0.5
                          ? "Low confidence — review"
                          : segment.confidence < 0.8
                            ? "Medium confidence"
                            : "High confidence"} ({segment.confidence.toFixed(2)})
                      </title>
                    )}
                    {segment.type === "bounding-box" ? (
                      <rect
                        x={segment.x}
                        y={segment.y}
                        width={segment.width}
                        height={segment.height}
                        fill={fill}
                        stroke={stroke}
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        onPointerDown={(event) => beginBoxMove(event, segment)}
                        className={tool === "select" ? "cursor-move" : "cursor-crosshair"}
                      />
                    ) : (
                      <polygon
                        points={segment.points.map((point) => `${point.x},${point.y}`).join(" ")}
                        fill={fill}
                        stroke={stroke}
                        strokeWidth={1}
                        strokeLinejoin="round"
                        vectorEffect="non-scaling-stroke"
                        onPointerDown={(event) => beginPolygonMove(event, segment)}
                        className={tool === "select" ? "cursor-move" : "cursor-crosshair"}
                      />
                    )}
                    <text
                      x={
                        segment.type === "bounding-box"
                          ? segment.x
                          : Math.min(...segment.points.map((point) => point.x))
                      }
                      y={
                        segment.type === "bounding-box"
                          ? Math.max(handleSize, segment.y - handleSize * 0.4)
                          : Math.max(
                              handleSize,
                              Math.min(...segment.points.map((point) => point.y)) - handleSize * 0.4,
                            )
                      }
                      fill="white"
                      stroke={stroke}
                      strokeWidth={handleSize * 0.9}
                      paintOrder="stroke"
                      fontSize={handleSize * 1.4}
                      fontWeight="600"
                      onPointerDown={(event) => {
                        if (segment.type === "bounding-box") beginBoxMove(event, segment);
                        else beginPolygonMove(event, segment);
                      }}
                    >
                      {index + 1}
                    </text>
                  </g>
                );
              })}

              {selectedBox &&
                Object.entries(getHandlePoints(selectedBox)).map(([handle, point]) => (
                  <rect
                    key={handle}
                    x={point.x - handleSize / 2}
                    y={point.y - handleSize / 2}
                    width={handleSize}
                    height={handleSize}
                    rx={handleSize * 0.15}
                    fill="white"
                    stroke="#b8893b"
                    strokeWidth={Math.max(2, handleSize * 0.18)}
                    vectorEffect="non-scaling-stroke"
                    className="cursor-crosshair"
                    onPointerDown={(event) => {
                      if (isLocked || tool !== "select" || selectedBox.type !== "bounding-box") {
                        return;
                      }
                      event.stopPropagation();
                      setSelectedId(selectedBox.id);
                      setOperation({
                        type: "resize-box",
                        id: selectedBox.id,
                        handle: handle as Handle,
                        start: toImagePoint(event),
                        original: selectedBox,
                      });
                      setOperationMoved(false);
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                  />
                ))}

              {selected?.type === "polygon" && (
                <>
                  {selected.points.map((point, index) => (
                    <circle
                      key={`${selected.id}-${index}`}
                      cx={point.x}
                      cy={point.y}
                      r={handleSize / 2}
                      fill="white"
                      stroke="#b8893b"
                      strokeWidth={Math.max(2, handleSize * 0.18)}
                      vectorEffect="non-scaling-stroke"
                      className="cursor-crosshair"
                      onPointerDown={(event) =>
                        beginVertexMove(event, selected, index)
                      }
                    />
                  ))}
                  {selectedPolygonScaleHandle && (
                    <circle
                      cx={selectedPolygonScaleHandle.x}
                      cy={selectedPolygonScaleHandle.y}
                      r={handleSize * 0.72}
                      fill="#b8893b"
                      stroke="white"
                      strokeWidth={Math.max(2, handleSize * 0.18)}
                      vectorEffect="non-scaling-stroke"
                      className="cursor-nwse-resize"
                      onPointerDown={(event) =>
                        beginPolygonScale(event, selected)
                      }
                    />
                  )}
                </>
              )}

              {draftBox?.type === "draw" && (
                <rect
                  x={Math.min(draftBox.start.x, draftBox.current.x)}
                  y={Math.min(draftBox.start.y, draftBox.current.y)}
                  width={Math.abs(draftBox.current.x - draftBox.start.x)}
                  height={Math.abs(draftBox.current.y - draftBox.start.y)}
                  fill="rgba(184,137,59,.16)"
                  stroke="#b8893b"
                  strokeDasharray={`${handleSize} ${handleSize / 2}`}
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
              )}

              {draftPoints.length > 0 && (
                <>
                  <polyline
                    points={draftPoints.map((point) => `${point.x},${point.y}`).join(" ")}
                    fill="none"
                    stroke="#b8893b"
                    strokeDasharray={`${handleSize} ${handleSize / 2}`}
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                    pointerEvents="none"
                  />
                  {draftPoints.map((point, index) => (
                    <circle
                      key={index}
                      cx={point.x}
                      cy={point.y}
                      r={handleSize / 2}
                      fill="white"
                      stroke="#b8893b"
                      strokeWidth={Math.max(2, handleSize * 0.18)}
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                  ))}
                </>
              )}
            </svg>
          </div>
        </div>
      </div>
    </section>
  );
}

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { apiUrl } from "./api";

export interface CanvasPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

export interface CanvasBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

interface Props {
  sourceUrl: string;
  maskUrl?: string | null;
  meta: { width: number; height: number };
  tool: "point" | "box";
  points: CanvasPoint[];
  box: CanvasBox | null;
  disabled?: boolean;
  onAddPoint: (point: CanvasPoint) => void;
  onChangeBox: (box: CanvasBox | null) => void;
}

export default function TurntableCanvas({
  sourceUrl,
  maskUrl,
  meta,
  tool,
  points,
  box,
  disabled,
  onAddPoint,
  onChangeBox,
}: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const [stageSize, setStageSize] = useState({ width: 1, height: 1 });
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        setStageSize({ width: Math.max(1, entry.contentRect.width), height: Math.max(1, entry.contentRect.height) });
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fitted = useMemo(() => {
    const scale = Math.min(stageSize.width / meta.width, stageSize.height / meta.height);
    const width = meta.width * scale;
    const height = meta.height * scale;
    return {
      left: (stageSize.width - width) / 2,
      top: (stageSize.height - height) / 2,
      width,
      height,
    };
  }, [meta.width, meta.height, stageSize.width, stageSize.height]);

  useEffect(() => {
    const canvas = overlayRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = Math.max(1, Math.round(fitted.width));
    const h = Math.max(1, Math.round(fitted.height));
    canvas.width = w;
    canvas.height = h;
    ctx.clearRect(0, 0, w, h);
    if (!maskUrl) return;

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      const d = imageData.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = d[i]!;
        if (lum >= 128) {
          d[i] = 16;
          d[i + 1] = 185;
          d[i + 2] = 129;
          d[i + 3] = 105;
        } else {
          d[i + 3] = 0;
        }
      }
      ctx.putImageData(imageData, 0, 0);
    };
    img.src = apiUrl(maskUrl);
    return () => {
      cancelled = true;
    };
  }, [maskUrl, fitted.width, fitted.height]);

  function toNormalized(event: PointerEvent<HTMLDivElement>, clampOutside = false): { x: number; y: number } | null {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const dx = event.clientX - rect.left - fitted.left;
    const dy = event.clientY - rect.top - fitted.top;
    if (!clampOutside && (dx < 0 || dy < 0 || dx > fitted.width || dy > fitted.height)) return null;
    return {
      x: Math.max(0, Math.min(1, dx / fitted.width)),
      y: Math.max(0, Math.min(1, dy / fitted.height)),
    };
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled) return;
    if (tool === "point") {
      const pos = toNormalized(event, false);
      if (pos) onAddPoint({ x: pos.x, y: pos.y, label: 1 });
      return;
    }
    const pos = toNormalized(event, true);
    if (!pos) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragStart(pos);
    setDragCurrent(pos);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragStart || tool !== "box") return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const dx = event.clientX - rect.left - fitted.left;
    const dy = event.clientY - rect.top - fitted.top;
    setDragCurrent({
      x: Math.max(0, Math.min(1, dx / fitted.width)),
      y: Math.max(0, Math.min(1, dy / fitted.height)),
    });
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    if (!dragStart || tool !== "box") return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const end = dragCurrent ?? dragStart;
    const nextBox: CanvasBox = {
      xMin: Math.min(dragStart.x, end.x),
      yMin: Math.min(dragStart.y, end.y),
      xMax: Math.max(dragStart.x, end.x),
      yMax: Math.max(dragStart.y, end.y),
    };
    setDragStart(null);
    setDragCurrent(null);
    if ((nextBox.xMax - nextBox.xMin) * meta.width >= 4 && (nextBox.yMax - nextBox.yMin) * meta.height >= 4) {
      onChangeBox(nextBox);
    }
  }

  const activeBox: CanvasBox | null = dragStart && dragCurrent
    ? {
        xMin: Math.min(dragStart.x, dragCurrent.x),
        yMin: Math.min(dragStart.y, dragCurrent.y),
        xMax: Math.max(dragStart.x, dragCurrent.x),
        yMax: Math.max(dragStart.y, dragCurrent.y),
      }
    : box;

  return (
    <div
      ref={stageRef}
      className={`turntable-canvas-stage${disabled ? " is-disabled" : ""}`}
      data-testid="turntable-canvas"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      role="application"
      aria-label={tool === "point" ? "点选商品选区画布" : "框选商品选区画布"}
    >
      <img
        src={apiUrl(sourceUrl)}
        alt="当前视图原图"
        draggable={false}
        style={{
          left: `${fitted.left}px`,
          top: `${fitted.top}px`,
          width: `${fitted.width}px`,
          height: `${fitted.height}px`,
        }}
      />
      <canvas
        ref={overlayRef}
        className="turntable-mask-overlay"
        style={{
          left: `${fitted.left}px`,
          top: `${fitted.top}px`,
          width: `${fitted.width}px`,
          height: `${fitted.height}px`,
        }}
      />
      {activeBox && (
        <div
          className="turntable-box-overlay"
          style={{
            left: `${fitted.left + activeBox.xMin * fitted.width}px`,
            top: `${fitted.top + activeBox.yMin * fitted.height}px`,
            width: `${(activeBox.xMax - activeBox.xMin) * fitted.width}px`,
            height: `${(activeBox.yMax - activeBox.yMin) * fitted.height}px`,
          }}
        />
      )}
      {points.map((pt, idx) => (
        <span
          key={idx}
          className={`marker ${pt.label === 1 ? "positive" : "negative"}`}
          style={{
            left: `${fitted.left + pt.x * fitted.width}px`,
            top: `${fitted.top + pt.y * fitted.height}px`,
          }}
        >
          {pt.label === 1 ? "+" : "−"}
        </span>
      ))}
      <span className="canvas-hint">
        {tool === "point" ? "点击商品主体位置即可（可多点覆盖不同部位）" : "按住拖动框选商品外框"}
      </span>
    </div>
  );
}

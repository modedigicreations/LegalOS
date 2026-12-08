'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Draw a signature with a finger, stylus or mouse. Optional: the typed name
 * is the signature; the drawing is added to the signing certificate.
 */
export function SignaturePad({ onChange }: { onChange: (pngBase64: string | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const [hasInk, setHasInk] = useState(false);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const rect = c.getBoundingClientRect();
    c.width = Math.round(rect.width * ratio);
    c.height = Math.round(rect.height * ratio);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#10204a';
  }, []);

  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const finish = () => {
    if (!drawing.current) return;
    drawing.current = false;
    last.current = null;
    const c = canvas.current;
    if (c && hasInkRef.current) onChange(c.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''));
  };
  const hasInkRef = useRef(false);

  return (
    <div className="sig-pad">
      <canvas
        ref={canvas}
        className="sig-canvas"
        aria-label="Signature drawing area. Optional: your typed name is your signature."
        role="img"
        data-testid="signature-pad"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drawing.current = true;
          last.current = point(e);
        }}
        onPointerMove={(e) => {
          if (!drawing.current || !last.current) return;
          const ctx = canvas.current?.getContext('2d');
          if (!ctx) return;
          const p = point(e);
          ctx.beginPath();
          ctx.moveTo(last.current.x, last.current.y);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
          last.current = p;
          if (!hasInkRef.current) {
            hasInkRef.current = true;
            setHasInk(true);
          }
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        onPointerLeave={finish}
      />
      <div className="sig-pad-foot">
        <span className="hint">{hasInk ? 'Signature drawn.' : 'Draw your signature here (optional).'}</span>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={!hasInk}
          onClick={() => {
            const c = canvas.current;
            const ctx = c?.getContext('2d');
            if (c && ctx) ctx.clearRect(0, 0, c.width, c.height);
            hasInkRef.current = false;
            setHasInk(false);
            onChange(null);
          }}
        >
          Clear
        </button>
      </div>
    </div>
  );
}

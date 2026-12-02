// The Map's two columns, the graph and the screen detail, with a handle between them to give either more room: drag
// it, or focus it and use the arrow keys (Home and End for the narrowest and widest panel, a double click or Enter for
// the default). The width is remembered in this browser. Below the shell breakpoint the columns stack and the handle
// hides (see screen-detail.css).
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from 'react';
import { clampSide, readSideWidth, SIDE_WIDTH, saveSideWidth } from '../../data/screen-detail-view.js';
import './screen-detail.css';

export function SplitGrid({ className, sideId, children }: { className: string; sideId: string; children: [ReactNode, ReactNode] }) {
  const grid = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(readSideWidth);
  const [dragging, setDragging] = useState(false);
  const total = () => grid.current?.getBoundingClientRect().width ?? Number.POSITIVE_INFINITY;
  const set = (w: number, keep = true) => {
    const next = clampSide(w, total());
    setWidth(next);
    if (keep) saveSideWidth(next);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = grid.current?.getBoundingClientRect();
    // The handle's middle follows the pointer; the panel takes what is right of it.
    if (dragging && box) set(box.right - e.clientX - 8, false);
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    saveSideWidth(width);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? SIDE_WIDTH.step * 4 : SIDE_WIDTH.step;
    const to: Record<string, number> = {
      ArrowLeft: width + step,
      ArrowRight: width - step,
      Home: SIDE_WIDTH.min,
      End: Number.POSITIVE_INFINITY,
      Enter: SIDE_WIDTH.initial,
    };
    const next = to[e.key];
    if (next === undefined) return;
    e.preventDefault();
    set(next);
  };

  const max = clampSide(Number.POSITIVE_INFINITY, total());
  // The grid's columns read the width from this variable (screen-detail.css), so the narrow layout can ignore it.
  const style: CSSProperties & Record<'--side-width', string> = { '--side-width': `${width}px` };
  return (
    <div ref={grid} className={`${className} split${dragging ? ' dragging' : ''}`} style={style}>
      {children[0]}
      {/* biome-ignore lint/a11y/useSemanticElements: a focusable, movable separator is the WAI-ARIA window splitter; <hr> can't take focus or keys. */}
      <div
        className="split-handle"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize the screen panel"
        aria-controls={sideId}
        aria-valuemin={SIDE_WIDTH.min}
        aria-valuemax={Number.isFinite(max) ? max : undefined}
        aria-valuenow={width}
        aria-valuetext={`Screen panel ${width} pixels wide`}
        title="Drag to resize · double-click to reset"
        data-testid="map-splitter"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onDoubleClick={() => set(SIDE_WIDTH.initial)}
      />
      {children[1]}
    </div>
  );
}

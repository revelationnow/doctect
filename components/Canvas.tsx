

import React, { useRef, useState, useEffect, useLayoutEffect, MouseEvent } from 'react';
import { AppState, TemplateElement, PageTemplate, AppNode, TraversalStep } from '../types';
import clsx from 'clsx';
import { CanvasElement } from './canvas/CanvasElement';
import { gridLeadingOffset } from './canvas/elementBounds';
import { ReadOnlyPagePreview } from './canvas/ReadOnlyPagePreview';
import { OverlayTextEditor } from './canvas/OverlayTextEditor';
import { SelectionHandles } from './canvas/SelectionHandles';
import { resolveActiveLayerId, nextZIndexInLayer } from '../services/layers';
import { hitTestPoint } from '../services/hitTest';
import { addToSelection, toggleSelection } from '../services/selection';
import { ZERO_TEXT_PADDING } from '../services/textPadding';
import { SelectUnderMenu } from './canvas/SelectUnderMenu';
import { useCanvasTextLayoutSession } from './canvas/useCanvasTextLayoutSession';
import type { CanvasTextLayoutSession } from '../services/canvasTextLayout';
import { readBrowserPreference } from '../services/browserPreferences';
import type { EditorElementIntent } from '../services/document/contracts';
import { useCanvasTouchGestures, TouchGestureHandlers, TAP_SLOP_PX } from '../hooks/useCanvasTouchGestures';
import { useTouchFit, TOUCH_CANVAS_GUTTER, MOUSE_CANVAS_GUTTER } from '../hooks/useTouchFit';
import { QuickFormatBar } from './canvas/QuickFormatBar';
import { useKeepEditedElementVisible, useQuickFormatAnchor, useTouchGestureActivity } from './canvas/useQuickFormatBar';
import { buildSnapTargets, type SnapTargets } from '../services/snapping/targets';
import { gridLine, snapMove, snapPoint, snapResize } from '../services/snapping/snap';
import { round2, sameGuides, type Box, type Guide, type Point, type SnapResult, type SnapSettings } from '../services/snapping/types';
import { gridDisplayStep, pullDistancePx } from '../services/snapping/settings';
import { computeResizedBox, rightAngleAabb, worldEdgesForHandle } from '../services/snapping/resize';
import { elementAabb, isRightAngle, rotateVector, unionBox } from '../services/geometry/elementBox';
import { SnapGuides } from './canvas/SnapGuides';
import { useViewOnly } from './editor-layout/ViewOnlyContext';

export interface CanvasInteraction {
    isCurrent(): boolean;
    start(): void;
    edit(intent: EditorElementIntent): void;
    select(ids: string[]): void;
    handoffToInline(): CanvasInteraction | undefined;
    end(): void;
    cancel(): void;
}

interface CanvasProps {
    template: PageTemplate;
    elements: TemplateElement[];
    selectedElementIds: string[];
    scale: number;
    tool: string;
    nodes: Record<string, AppNode>;
    currentNodeId: string;
    snapToGrid: boolean;
    showGrid: boolean;
    /** Snap grid spacing in pt (default 10). */
    gridSize?: number;
    /** Snap to other objects and the page while moving, resizing and drawing (default off here; the editor passes the preference). */
    smartGuides?: boolean;
    onUpdateElements: (elements: TemplateElement[], saveHistory?: boolean) => void;
    onSelectElements: (ids: string[]) => void;
    onZoom: (newScale: number) => void;
    onInteractionStart: () => void;
    onInteractionEnd?: () => void;
    onInteractionCancel?: () => void;
    onEditElements?: (intent: EditorElementIntent) => void;
    captureInteraction?: () => CanvasInteraction | undefined;
    onSwitchToSelect?: () => void;
    activeLayerId?: string;
    /** Previews greyscale export: renders the elements layer desaturated. */
    greyscalePreview?: boolean;
    textLayoutSession?: CanvasTextLayoutSession;
    /** 'touch' routes one-finger gestures through the mouse handlers; default 'mouse' is the unchanged desktop path. */
    inputMode?: 'mouse' | 'touch';
    /** Touch "fit": whenever this changes to a truthy value, the page width is fitted via onZoom. */
    fitSignal?: number;
    /** Touch "Select multiple": taps and long-press picks toggle elements in and out of the selection; empty-canvas taps are inert. */
    multiSelect?: boolean;
}

const MIN_DRAG_THRESHOLD = 5;
/** Shared empty guide list: the non-snapping move path and endSnap pass it so no move allocates. */
const NO_GUIDES: Guide[] = [];
const CREATION_TOOLS = ['rect', 'ellipse', 'triangle', 'text', 'grid', 'line'];
export { TOUCH_CANVAS_GUTTER };
/** Marks the page's content wrapper inside the scroll container; the phone touch CSS pads it for the tool pill. */
export const CANVAS_CONTENT_ATTR = 'data-canvas-content';
export const TOUCH_DEFAULT_SIZE: Record<string, { w: number; h: number }> = {
    rect: { w: 120, h: 80 }, ellipse: { w: 120, h: 80 }, triangle: { w: 120, h: 100 },
    grid: { w: 240, h: 120 }, line: { w: 120, h: 0 },
};

type InlineEditingSession = { elementId: string; owner?: CanvasInteraction; hasSavedHistory: boolean; finished?: boolean };

/** A point with a snap result applied: each snapped axis is rounded to 0.01 pt, the other left raw. */
const snappedPoint = (p: Point, r: SnapResult): Point =>
    ({ x: r.snappedX ? round2(p.x + r.dx) : p.x, y: r.snappedY ? round2(p.y + r.dy) : p.y });

// Helper: Convert degrees to radians
const toRad = (deg: number) => deg * Math.PI / 180;

// Helper: Rotate a point around a center
const rotatePoint = (x: number, y: number, cx: number, cy: number, angle: number) => {
    const rad = toRad(angle);
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = x - cx;
    const dy = y - cy;
    return {
        x: cx + dx * cos - dy * sin,
        y: cy + dx * sin + dy * cos
    };
};

const traverseGridData = (
    currentNodes: string[],
    steps: TraversalStep[],
    depth: number,
    nodes: Record<string, AppNode>
): string[] => {
    if (depth >= steps.length) return currentNodes;
    if (!currentNodes || currentNodes.length === 0) return [];

    const step = steps[depth];
    const nextLevelNodes: string[] = [];

    currentNodes.forEach(nodeId => {
        const node = nodes[nodeId];
        if (!node) return;

        let targetNode = node;
        if (node.referenceId && nodes[node.referenceId]) {
            targetNode = nodes[node.referenceId];
        }

        const children = targetNode.children || [];

        const start = step.sliceStart || 0;
        const end = step.sliceCount !== undefined ? start + step.sliceCount : undefined;
        const sliced = children.slice(start, end);

        nextLevelNodes.push(...sliced);
    });

    return traverseGridData(nextLevelNodes, steps, depth + 1, nodes);
};

// Helper: Calculate the "Visual" bounds of a group if it were rotated by 'rotation'.
// This finds the tightest box that, when rotated by 'rotation', encloses the elements.
const getRotatedGroupBounds = (elements: TemplateElement[], rotation: number) => {
    if (elements.length === 0) return null;

    // Robust Strategy: Un-rotate all points around (0,0) to find the aligned box in the un-rotated frame.
    // Then place that box back in the world.

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    elements.forEach(el => {
        // 1. Get Element World Corners
        const ox = el.transformOrigin ? el.transformOrigin.x : 0.5;
        const oy = el.transformOrigin ? el.transformOrigin.y : 0.5;
        const anchorX = el.x + el.w * ox;
        const anchorY = el.y + el.h * oy;
        const corners = [
            { x: el.x, y: el.y },
            { x: el.x + el.w, y: el.y },
            { x: el.x + el.w, y: el.y + el.h },
            { x: el.x, y: el.y + el.h }
        ].map(p => rotatePoint(p.x, p.y, anchorX, anchorY, el.rotation || 0));

        // 2. Un-rotate around (0,0)
        corners.forEach(p => {
            const up = rotatePoint(p.x, p.y, 0, 0, -rotation);
            minX = Math.min(minX, up.x);
            minY = Math.min(minY, up.y);
            maxX = Math.max(maxX, up.x);
            maxY = Math.max(maxY, up.y);
        });
    });

    const uW = maxX - minX;
    const uH = maxY - minY;

    // Center of the un-rotated box
    const uCx = minX + uW / 2;
    const uCy = minY + uH / 2;

    // 3. Rotate the center back
    const finalCenter = rotatePoint(uCx, uCy, 0, 0, rotation);

    const result = {
        x: finalCenter.x - uW / 2,
        y: finalCenter.y - uH / 2,
        w: uW,
        h: uH,
        rotation: rotation
    };

    return result;
};

const getConstrainedCreationBounds = (start: { x: number, y: number }, current: { x: number, y: number }, tool: string, isConstrained: boolean) => {
    let x = Math.min(start.x, current.x);
    let y = Math.min(start.y, current.y);
    let w = Math.abs(current.x - start.x);
    let h = Math.abs(current.y - start.y);
    let finalCurrent = { ...current };

    if (isConstrained) {
        if (tool === 'line') {
            const dx = current.x - start.x;
            const dy = current.y - start.y;
            const angle = Math.atan2(dy, dx);
            let degrees = angle * (180 / Math.PI);
            degrees = Math.round(degrees / 45) * 45;
            const rad = degrees * (Math.PI / 180);
            const length = Math.sqrt(dx * dx + dy * dy);
            
            finalCurrent.x = start.x + length * Math.cos(rad);
            finalCurrent.y = start.y + length * Math.sin(rad);

            x = Math.min(start.x, finalCurrent.x);
            y = Math.min(start.y, finalCurrent.y);
            w = Math.abs(finalCurrent.x - start.x);
            h = Math.abs(finalCurrent.y - start.y);
        } else {
            const size = Math.max(w, h);
            w = size;
            h = size;
            x = start.x < current.x ? start.x : start.x - size;
            y = start.y < current.y ? start.y : start.y - size;
            
            finalCurrent.x = start.x < current.x ? start.x + size : start.x - size;
            finalCurrent.y = start.y < current.y ? start.y + size : start.y - size;
        }
    }

    return { x, y, w, h, start, current: finalCurrent };
};


export const Canvas: React.FC<CanvasProps> = ({
    template: sourceTemplate,
    elements,
    selectedElementIds,
    scale,
    tool,
    nodes,
    currentNodeId,
    snapToGrid,
    showGrid,
    gridSize = 10,
    smartGuides = false,
    onUpdateElements,
    onSelectElements: reportSelection,
    onZoom,
    onInteractionStart: legacyInteractionStart,
    onInteractionEnd: legacyInteractionEnd,
    onInteractionCancel: legacyInteractionCancel,
    onEditElements: reportEditElements,
    captureInteraction,
    onSwitchToSelect,
    activeLayerId,
    greyscalePreview,
    textLayoutSession: injectedTextLayoutSession,
    inputMode = 'mouse',
    fitSignal,
    multiSelect = false,
}) => {
    const isTouch = inputMode === 'touch';
    // Past this many page units a press is a drag, and snapping may run. A finger stays a tap until
    // it leaves the gesture hook's tap slop (8 screen px), so on touch the gate is at least that far
    // in page units: a sub-slop roll must never snap an element onto a neighbour.
    const dragThreshold = isTouch ? Math.max(MIN_DRAG_THRESHOLD, TAP_SLOP_PX / scale) : MIN_DRAG_THRESHOLD;
    // Historical non-record layer cells remain in the owner/export. Rendering
    // and ID-based hit testing consume only usable records, never write them back.
    const interaction = useRef<CanvasInteraction | undefined>(undefined);
    const onInteractionStart = () => captureInteraction ? interaction.current?.start() : legacyInteractionStart();
    const onInteractionEnd = captureInteraction ? () => interaction.current?.end() : legacyInteractionEnd;
    const onInteractionCancel = captureInteraction ? () => interaction.current?.cancel() : legacyInteractionCancel;
    const onEditElements = reportEditElements && ((intent: EditorElementIntent) => captureInteraction ? interaction.current?.edit(intent) : reportEditElements(intent));
    const template = React.useMemo(() => onEditElements ? { ...sourceTemplate,
        layers: sourceTemplate.layers?.filter(layer => layer && typeof layer === 'object' && !Array.isArray(layer) && typeof layer.id === 'string'),
    } : sourceTemplate, [sourceTemplate, !!onEditElements]);
    const textLayoutSession = useCanvasTextLayoutSession(injectedTextLayoutSession);
    const containerRef = useRef<HTMLDivElement>(null);
    const outerContainerRef = useRef<HTMLDivElement>(null);
    const zoomTarget = useRef<{ mx: number; my: number; cx: number; cy: number } | null>(null);

    const [isDragging, setIsDragging] = useState(false);
    const [isResizing, setIsResizing] = useState(false);
    const [isRotating, setIsRotating] = useState(false);
    const [isPanning, setIsPanning] = useState(false);
    const [isDraggingPivot, setIsDraggingPivot] = useState(false);
    const [temporaryGroupPivot, setTemporaryGroupPivot] = useState<{ x: number, y: number } | null>(null); // Visual only pivot for groups
    const hasSavedHistory = useRef(false);

    // Drag State
    const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
    const [initialPositions, setInitialPositions] = useState<Record<string, { x: number, y: number }>>({});
    const [panStart, setPanStart] = useState<{ x: number, y: number, scrollLeft: number, scrollTop: number } | null>(null);

    // Resize State
    const [resizeHandle, setResizeHandle] = useState<string | null>(null);
    const initialResizeStateRef = useRef<any>(null); // For resize start state
    const initialGroupPivotRef = useRef<{ x: number, y: number } | null>(null); // To track pivot movement during drag
    // Rotation State
    const [initialRotation, setInitialRotation] = useState<number>(0);

    // Ghost element for creation
    const [newShapeStart, setNewShapeStart] = useState<{ x: number, y: number } | null>(null);
    const [newShapeCurrent, setNewShapeCurrent] = useState<{ x: number, y: number } | null>(null);
    const [isConstrained, setIsConstrained] = useState(false);

    // Marquee Selection State
    const [isSelecting, setIsSelecting] = useState(false);
    const [selectionBox, setSelectionBox] = useState<{ x: number, y: number, w: number, h: number } | null>(null);

    // Inline Editing State
    const [inlineEditing, setInlineEditing] = useState<InlineEditingSession | null>(null);
    const editingElementId = inlineEditing?.elementId ?? null;
    const beginInlineEditing = (elementId: string, owner?: CanvasInteraction) => {
        if (captureInteraction && !owner?.isCurrent()) return;
        setInlineEditing({ elementId, owner, hasSavedHistory: false });
    };
    // Desktop double-click and touch double-tap enter editing here. Touch hands over the owner it
    // already holds (see selectThroughTap); desktop captures a fresh one, as before.
    const viewOnly = useViewOnly();
    const beginEditing = (element: TemplateElement, owner?: CanvasInteraction) => {
        if (viewOnly) return;
        const layer = element.layerId ? template.layers?.find(item => item.id === element.layerId) : undefined;
        if (!layer?.locked) beginInlineEditing(element.id, owner ?? captureInteraction?.());
    };
    const finishInlineEditing = (session: InlineEditingSession) => {
        // A session ends once: the overlay's blur and the unmount cleanup below can both reach here
        // (Chromium blurs a focused element it removes; Firefox does not).
        if (session.finished) return;
        session.finished = true;
        if (captureInteraction) session.owner?.end();
        else if (onEditElements) onInteractionEnd?.();
        setInlineEditing(current => current === session ? null : current);
    };
    // A layout swap (a window crossing a breakpoint) remounts the canvas under a new parent while
    // an inline edit may be open; end its session so the typed text is one committed history step.
    const inlineEditingRef = useRef(inlineEditing);
    inlineEditingRef.current = inlineEditing;
    const finishInlineEditingRef = useRef(finishInlineEditing);
    finishInlineEditingRef.current = finishInlineEditing;
    useEffect(() => () => {
        const session = inlineEditingRef.current;
        if (session) finishInlineEditingRef.current(session);
    }, []);
    // Edits made during an inline session (the overlay's text changes; quick-format taps while the
    // keyboard is up) commit through the session's own owner, so the session stays one history step.
    const patchInlineSession = (session: InlineEditingSession, id: string, updates: Partial<TemplateElement>) => {
        if (captureInteraction) {
            const owner = session.owner;
            if (!owner?.isCurrent()) return;
            owner.start();
            owner.edit({ type: 'patch', updates: [{ id, patch: updates }] });
        } else if (onEditElements) {
            if (!session.hasSavedHistory) {
                onInteractionStart(); session.hasSavedHistory = true;
            }
            onEditElements({ type: 'patch', updates: [{ id, patch: updates }] });
        } else onUpdateElements(elements.map(e => e.id === id ? { ...e, ...updates } : e), false);
    };
    // Touch taps never move focus (the gesture hook cancels pointerdown), so a tap outside the
    // inline editor commits the edit explicitly: blurring the focused editor runs the overlay's
    // onFinish; the direct finish covers an editor that had already lost focus. Both are idempotent.
    const commitInlineEditing = () => {
        if (!inlineEditing) return;
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('[data-canvas-event-owner="inline-text"]')) active.blur();
        finishInlineEditing(inlineEditing);
    };
    const [selectUnderMenu, setSelectUnderMenu] = useState<{ x: number; y: number; stack: TemplateElement[] } | null>(null);
    const [menuHoverId, setMenuHoverId] = useState<string | null>(null);

    // Group Transform State
    const initialGroupElements = useRef<TemplateElement[]>([]);
    const initialGroupBoundsRef = useRef<TemplateElement | null>(null); // For rotating group visualization
    // Alt-click cycle state: last click point + current depth in the stack
    const altCycleRef = useRef<{ x: number; y: number; index: number } | null>(null);
    // Tracks whether the pointer moved past the drag threshold since the last mousedown,
    // and the overlapping stack armed for plain-click cycling (top -> bottom ids).
    const movedSinceDownRef = useRef(false);
    const clickCycleStackRef = useRef<string[] | null>(null);
    // Shift-click cycling: which stack member of the current selection to swap on a clean click.
    const shiftCycleRef = useRef<{ stackIds: string[]; member: string } | null>(null);
    // Ctrl/Cmd-drag duplicates: the ids to copy, held until the press becomes a drag, so a
    // Ctrl-click (on a Mac, Control-click is a right-click) never leaves a hidden copy behind.
    const pendingCloneRef = useRef<string[] | null>(null);
    // The copies a Ctrl/Cmd drag made and where they started. React renders mousemove updates
    // later, so the next move can arrive before the canvas has the copies; it still drags them.
    const cloneDragRef = useRef<{ clones: TemplateElement[], positions: Record<string, { x: number, y: number }> } | null>(null);
    // Snapping for the current gesture: targets are built once, on the first move that snaps (a
    // click never pays for them), and dropped when the gesture ends or is cancelled.
    const snapSessionRef = useRef<{ targets: SnapTargets; startBox: Box | null } | null>(null);
    // The raw press point of a shape being drawn: newShapeStart may be snapped once the press is a
    // drag, while tap-ness is judged on the raw distance the pointer travelled.
    const newShapePressRef = useRef<Point | null>(null);
    const lastPointerRef = useRef<Point | null>(null);
    const [guides, setGuides] = useState<Guide[]>(NO_GUIDES);
    // An unchanged guide set keeps the previous array, so a snapped move that draws the same
    // guides (and the non-snapping path's NO_GUIDES) does not re-render the canvas.
    const showGuides = (next: Guide[]) => setGuides(prev => (sameGuides(prev, next) ? prev : next));
    const endSnap = () => { snapSessionRef.current = null; showGuides(NO_GUIDES); };
    const snapSettingsFor = (e: { altKey?: boolean }): SnapSettings | null =>
        (snapToGrid || smartGuides) && !e.altKey
            ? { grid: snapToGrid ? gridSize : null, guides: smartGuides, threshold: pullDistancePx(inputMode) / scale }
            : null;
    const snapTargetsFor = (excludeIds: string[]) => {
        if (!snapSessionRef.current) snapSessionRef.current = {
            targets: buildSnapTargets({ elements, layers: template.layers, excludeIds,
                page: { w: template.width, h: template.height }, nodes, currentNodeId }),
            startBox: null,
        };
        return snapSessionRef.current;
    };
    const [persistentGroupRotation, setPersistentGroupRotation] = useState(0);

    // Reset persistent rotation and pivots when selection changes
    useEffect(() => {
        setPersistentGroupRotation(0);
        initialGroupBoundsRef.current = null;
        setTemporaryGroupPivot(null); // Reset group pivot
    }, [selectedElementIds.join(',')]);

    const getGroupBounds = (ids: string[]) => {
        if (ids.length === 0) return null;
        // Even for single items in a group selection, we might want consistent logic, but single works fine.

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        // ... (rest of logic same)

        ids.forEach(id => {
            const el = elements.find(e => e.id === id);
            if (!el) return;

            // Calculate corners of rotated element
            const ox = el.transformOrigin ? el.transformOrigin.x : 0.5;
            const oy = el.transformOrigin ? el.transformOrigin.y : 0.5;
            const cx = el.x + el.w * ox;
            const cy = el.y + el.h * oy;
            const r = el.rotation || 0;

            const corners = [
                { x: el.x, y: el.y },
                { x: el.x + el.w, y: el.y },
                { x: el.x + el.w, y: el.y + el.h },
                { x: el.x, y: el.y + el.h }
            ];

            corners.forEach(p => {
                const rotated = rotatePoint(p.x, p.y, cx, cy, r);
                minX = Math.min(minX, rotated.x);
                maxX = Math.max(maxX, rotated.x);
                minY = Math.min(minY, rotated.y);
                maxY = Math.max(maxY, rotated.y);
            });
        });

        if (minX === Infinity) return null;

        return {
            id: 'selection-group',
            type: 'group' as const, // Cast to any to satisfy TemplateElement type constraint slightly loosely or use a compatible object
            x: minX,
            y: minY,
            w: maxX - minX,
            h: maxY - minY,
            rotation: 0,
            zIndex: 9999
        } as unknown as TemplateElement;
    };

    const groupBounds = React.useMemo(() => {
        return selectedElementIds.length > 1 ? getGroupBounds(selectedElementIds) : null;
    }, [selectedElementIds, elements]); // Recalculate when selection or elements change

    // Locked or hidden layers are not editable on the canvas: the Layers panel may still
    // SELECT such an element (escape hatch), but we must not render its transform handles
    // or let the handle mousedown paths act on it. Legacy elements (no layerId / no
    // layers) are treated as unlocked + visible.
    const isElementTransformable = (el: TemplateElement | undefined) => {
        if (!el) return false;
        const layer = el.layerId ? template.layers?.find(l => l.id === el.layerId) : undefined;
        return !(layer && (layer.locked || layer.visible === false));
    };
    const singleSelectedTransformable = selectedElementIds.length === 1
        ? isElementTransformable(elements.find(el => el.id === selectedElementIds[0]))
        : true; // group / no single selection: unaffected by this guard


    // Zoom to `requested` (clamped) keeping the content under the client point in place; shared by
    // ctrl+wheel and touch pinch. The scroll correction happens in the layout effect below.
    const zoomAroundClientPoint = (clientX: number, clientY: number, requested: number) => {
        const el = outerContainerRef.current;
        if (!el) return;
        const newScale = Math.max(0.2, Math.min(10, requested));
        if (!(Math.abs(newScale - scale) > 0.001)) return; // also drops NaN, as the wheel path always did
        const rect = el.getBoundingClientRect();
        const mx = clientX - rect.left;
        const my = clientY - rect.top;
        zoomTarget.current = { mx, my, cx: (mx + el.scrollLeft) / scale, cy: (my + el.scrollTop) / scale };
        onZoom(newScale);
    };

    // Handle Wheel Zoom (Ctrl + Scroll)
    useEffect(() => {
        const el = outerContainerRef.current;
        if (!el) return;

        const handleWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                // Standard multiplicative zoom: scale * (1 + (-deltaY * 0.002)).
                zoomAroundClientPoint(e.clientX, e.clientY, scale * (1 - e.deltaY * 0.002));
            }
        };

        el.addEventListener('wheel', handleWheel, { passive: false });
        return () => el.removeEventListener('wheel', handleWheel);
    }, [scale, onZoom]);

    // Pinch factors are relative to the previous move while the scale prop may lag a render, so
    // track the requested scale between moves and resync whenever the prop catches up.
    const pinchScaleRef = useRef<number | null>(null);
    useEffect(() => { pinchScaleRef.current = null; }, [scale]);

    // Fit: zoom so the page width fills the viewport minus a gutter on each side. Requested by the
    // narrow layouts (touch or a narrow mouse window) through fitSignal; desktop passes none.
    useTouchFit(outerContainerRef, {
        enabled: fitSignal !== undefined, fitSignal, pageWidth: template.width, scale, onZoom,
        gutter: isTouch ? TOUCH_CANVAS_GUTTER : MOUSE_CANVAS_GUTTER,
    });

    // Adjust scroll position after zoom to keep cursor over the same content point
    useLayoutEffect(() => {
        if (zoomTarget.current && outerContainerRef.current) {
            const { mx, my, cx, cy } = zoomTarget.current;
            const el = outerContainerRef.current;

            const newScrollLeft = cx * scale - mx;
            const newScrollTop = cy * scale - my;

            el.scrollLeft = newScrollLeft;
            el.scrollTop = newScrollTop;

            zoomTarget.current = null;
        }
    }, [scale]);


    const clientToCanvas = (clientX: number, clientY: number) => {
        if (!containerRef.current) return { x: 0, y: 0 };
        const rect = containerRef.current.getBoundingClientRect();
        return { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
    };
    const getMouseCoords = (e: MouseEvent) => clientToCanvas(e.clientX, e.clientY);

    const getElementBounds = (el: TemplateElement) => {
        if (el.type === 'grid' && el.gridConfig) {
            const { cols, gapX, gapY, sourceType, sourceId, dataSliceStart, dataSliceCount, traversalPath } = el.gridConfig;
            let items: any[] = [];

            let roots: string[] = [];
            if (sourceType === 'current') {
                if (nodes[currentNodeId]) roots = [currentNodeId];
            } else if (sourceType === 'specific' && sourceId) {
                if (nodes[sourceId]) roots = [sourceId];
            }

            if (traversalPath && traversalPath.length > 0) {
                items = traverseGridData(roots, traversalPath, 0, nodes);
            } else {
                if (roots.length > 0) {
                    const r = nodes[roots[0]];
                    if (r) items = r.children || [];
                }
            }

            // Apply Slice
            const start = dataSliceStart || 0;
            const limit = dataSliceCount;
            if (start > 0 || limit !== undefined) {
                const end = limit !== undefined ? start + limit : undefined;
                items = items.slice(start, end);
            }

            const displayCount = items.length > 0 ? items.length : 6;
            const colCount = Math.max(1, cols || 3);

            const offset = gridLeadingOffset(el.gridConfig, items, nodes, colCount);
            const rowCount = Math.max(1, Math.ceil((displayCount + offset) / colCount));

            const totalW = colCount * el.w + (colCount - 1) * (gapX ?? 10);
            const totalH = rowCount * el.h + (rowCount - 1) * (gapY ?? 10);

            return { x: el.x, y: el.y, w: totalW, h: totalH };
        }
        return { x: el.x, y: el.y, w: el.w, h: el.h };
    };

    // Emit only operation-owned geometry, never a stale complete content record.
    const updateGeometry = (next: TemplateElement[], fields: (keyof TemplateElement)[], save = false) => {
        if (!onEditElements) { onUpdateElements(next, save); return; }
        const updates = next.flatMap((element, index) => element === elements[index] ? [] : [{ id: element.id,
            patch: Object.fromEntries(fields.filter(field => Object.hasOwn(element, field)
                && (field !== 'autoWidth' || element.type === 'text')).map(field => [field, element[field]])) }]);
        onEditElements({ type: 'patch', updates });
    };
    const appendElements = (added: TemplateElement[], selected: string[], save = false) => {
        if (onEditElements) { ownSelection.current = JSON.stringify(selected); onEditElements({ type: 'append', elements: added, selectedElementIds: selected }); }
        else { onUpdateElements([...elements, ...added], save); onSelectElements(selected); }
    };
    const selectionKey = JSON.stringify(selectedElementIds);
    const ownSelection = useRef(selectionKey);
    const onSelectElements = (ids: string[]) => {
        ownSelection.current = JSON.stringify(ids);
        if (captureInteraction) interaction.current?.select(ids); else reportSelection(ids);
    };
    const cancelInteraction = () => {
        if (editingElementId) return; // Inline text Escape accepts through OverlayTextEditor.
        onInteractionCancel?.();
        setNewShapeStart(null); setNewShapeCurrent(null); setIsSelecting(false); setSelectionBox(null);
        setIsDragging(false); setIsResizing(false); setIsRotating(false); setIsPanning(false); setIsDraggingPivot(false);
        hasSavedHistory.current = false; setInitialPositions({});
        initialGroupElements.current = []; initialResizeStateRef.current = null;
        clickCycleStackRef.current = null; shiftCycleRef.current = null; pendingCloneRef.current = null; cloneDragRef.current = null; endSnap();
    };
    useLayoutEffect(() => {
        if (onEditElements && ownSelection.current !== selectionKey) {
            if (inlineEditing) {
                if (captureInteraction) inlineEditing.owner?.end(); else onInteractionEnd?.();
                setInlineEditing(null);
            }
            else cancelInteraction();
        }
        ownSelection.current = selectionKey;
    }, [selectionKey]);
    // Cancel operation on Escape key
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                if (onInteractionCancel) { cancelInteraction(); return; }
                setNewShapeStart(null);
                setNewShapeCurrent(null);
                setIsSelecting(false);
                setSelectionBox(null);
                setIsDragging(false);
                setIsResizing(false);
                setIsRotating(false);
                setIsPanning(false);
                endSnap();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [onInteractionCancel, editingElementId]);

    // Helper to calculate visual bounds handling persistent rotation
    const calculateVisualGroupBounds = (currentGroupBounds: TemplateElement, rotation: number) => {
        const cx = currentGroupBounds.x + currentGroupBounds.w / 2;
        const cy = currentGroupBounds.y + currentGroupBounds.h / 2;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        selectedElementIds.forEach(id => {
            const el = elements.find(e => e.id === id);
            if (!el) return;
            const elCx = el.x + el.w / 2;
            const elCy = el.y + el.h / 2;
            const corners = [
                { x: el.x, y: el.y },
                { x: el.x + el.w, y: el.y },
                { x: el.x + el.w, y: el.y + el.h },
                { x: el.x, y: el.y + el.h }
            ];
            const r = el.rotation || 0;
            const worldCorners = corners.map(p => rotatePoint(p.x, p.y, elCx, elCy, r));

            worldCorners.forEach(p => {
                const unrotated = rotatePoint(p.x, p.y, cx, cy, -rotation);
                minX = Math.min(minX, unrotated.x);
                maxX = Math.max(maxX, unrotated.x);
                minY = Math.min(minY, unrotated.y);
                maxY = Math.max(maxY, unrotated.y);
            });
        });

        if (minX !== Infinity) {
            const uw = maxX - minX;
            const uh = maxY - minY;
            const uCx = minX + uw / 2;
            const uCy = minY + uh / 2;
            const center = rotatePoint(uCx, uCy, cx, cy, rotation);

            return {
                id: 'selection-group',
                type: 'group' as any,
                x: center.x - uw / 2,
                y: center.y - uh / 2,
                w: uw,
                h: uh,
                rotation: rotation,
                zIndex: 9999
            } as any;
        }
        return currentGroupBounds;
    };

    const isEditablePointerEvent = (e: MouseEvent) => {
        const target = e.target instanceof Element ? e.target : null;
        // The overlay owns its whole click-to-focus box, not just editable text.
        const inlineScope = target?.closest('[data-canvas-event-owner="inline-text"]');
        if (inlineScope && e.currentTarget.contains(inlineScope)) return true;
        const editable = target?.closest('[contenteditable]');
        return !!editable && e.currentTarget.contains(editable)
            && editable.matches('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
    };

    const openSelectUnderMenuAt = (clientX: number, clientY: number) => {
        if (viewOnly) return false;
        const stack = hitTestPoint(clientToCanvas(clientX, clientY), elements, template.layers, nodes, currentNodeId);
        if (stack.length === 0) return false;
        setSelectUnderMenu({ x: clientX, y: clientY, stack });
        return true;
    };

    const handleContextMenu = (e: MouseEvent) => {
        if (isEditablePointerEvent(e)) return;
        // Touch: the gesture hook's long-press owns this menu; only suppress the native one.
        if (isTouch) { e.preventDefault(); return; }
        if (captureInteraction) interaction.current = captureInteraction();
        if (tool !== 'select') return;
        // Opens over an element; otherwise let the browser menu through on empty canvas.
        if (openSelectUnderMenuAt(e.clientX, e.clientY)) e.preventDefault();
    };

    const handleMouseDown = (e: MouseEvent) => {
        // Native caret/selection input is not a new Canvas interaction.
        if (isEditablePointerEvent(e)) return;
        // A release the browser swallowed (a native menu opened mid-drag) leaves the previous
        // gesture's session and guides behind: every press starts snapping afresh, including one
        // the editor refuses an interaction for.
        endSnap();
        if (captureInteraction) {
            interaction.current = captureInteraction();
            if (!interaction.current) return;
        }
        // Reset history save flag for new interactions
        hasSavedHistory.current = false;

        // 1. Panning Logic (Hand Tool or Spacebar or Middle Click)
        if (tool === 'hand' || e.button === 1) {
            setIsPanning(true);
            if (outerContainerRef.current) {
                setPanStart({
                    x: e.clientX,
                    y: e.clientY,
                    scrollLeft: outerContainerRef.current.scrollLeft,
                    scrollTop: outerContainerRef.current.scrollTop
                });
            }
            e.preventDefault();
            return;
        }

        const coords = getMouseCoords(e);

        // 2. Creation Mode
        if (CREATION_TOOLS.includes(tool)) {
            // The press is raw and builds no targets: a tap must not snap (beside two targets, a
            // snapped press and a snapped wobble could be 10 pt apart, a sliver of a shape). The
            // start corner snaps on the first move past the drag threshold instead.
            movedSinceDownRef.current = false;
            newShapePressRef.current = coords;
            setNewShapeStart(coords);
            setNewShapeCurrent(coords);
            return;
        }

        // 3. Selection / Transform Logic
        if (tool === 'select') {
            const targetEl = e.target as HTMLElement;

            // Alt-click: cycle through the stack under the cursor (visible + unlocked layers, top -> bottom)
            if (e.altKey) {
                const stack = hitTestPoint(coords, elements, template.layers, nodes, currentNodeId);
                if (stack.length > 0) {
                    const prev = altCycleRef.current;
                    const samePoint = !!prev && Math.abs(prev.x - coords.x) < 3 && Math.abs(prev.y - coords.y) < 3;
                    const index = samePoint ? (prev!.index + 1) % stack.length : 0;
                    altCycleRef.current = { x: coords.x, y: coords.y, index };
                    const id = stack[index].id;
                    if (e.shiftKey) {
                        // Shift+Alt: cycle-ADD — each click adds the next stack member down.
                        onSelectElements(selectedElementIds.includes(id) ? selectedElementIds : [...selectedElementIds, id]);
                    } else {
                        onSelectElements([id]);
                    }
                    e.preventDefault();
                    return;
                }
            }

            // Any non-Alt click resets the Alt-click cycle
            altCycleRef.current = null;
            // Reset click-drag/cycle trackers for this fresh press.
            movedSinceDownRef.current = false;
            clickCycleStackRef.current = null;
            shiftCycleRef.current = null;

            let clickedId = targetEl.closest('[data-element-id]')?.getAttribute('data-element-id') ?? null;
            // Locked layers: still rendered, but clicks pass through as if the canvas were empty
            if (clickedId) {
                const clickedEl = elements.find(el => el.id === clickedId);
                const clickedLayer = clickedEl?.layerId ? template.layers?.find(l => l.id === clickedEl.layerId) : undefined;
                if (clickedLayer?.locked) clickedId = null;
            }

            // A locked/hidden single selection renders no handles; guard the handle
            // mousedown paths too so a stale/synthetic handle event can never transform it.
            const handlesActive = singleSelectedTransformable;

            // Check for Pivot Handle (Transform Origin)
            if (handlesActive && targetEl.closest('[data-pivot-handle]')) {
                setIsDraggingPivot(true);
                setDragStart(coords); // Track mouse start

                // Snapshot initial states
                // We use initialGroupElements even for single element to store the snapshot
                initialGroupElements.current = elements.filter(el => selectedElementIds.includes(el.id));

                if (selectedElementIds.length > 1) {
                    // For group, we just initialize/confirm the pivot
                    // If no explicit pivot yet, start at center
                    // ... existing logic ...
                    if (!temporaryGroupPivot && groupBounds) {
                        setTemporaryGroupPivot({
                            x: groupBounds.x + groupBounds.w / 2,
                            y: groupBounds.y + groupBounds.h / 2
                        });
                    }
                } else if (selectedElementIds.length === 1) {
                    // Single element persistence handled in Move
                }

                e.stopPropagation();
                return;
            }

            // Check for Rotation Handle
            if (handlesActive && targetEl.closest('[data-rotate-handle]')) {
                if (selectedElementIds.length > 1 && groupBounds) {
                    // Group Rotation
                    setIsRotating(true);

                    // Snapshot initial states for all selected elements
                    initialGroupElements.current = elements.filter(el => selectedElementIds.includes(el.id));

                    let initialBounds = groupBounds;
                    // IF we have persistent rotation, use the VISUAL bounds as initial, not the AABB
                    if (persistentGroupRotation !== 0) {
                        const vb = getRotatedGroupBounds(initialGroupElements.current, persistentGroupRotation);
                        if (vb) initialBounds = { ...initialBounds, ...vb };
                    }
                    initialGroupBoundsRef.current = initialBounds;

                    // Calculate initial mouse angle for delta rotation
                    const cx = initialBounds.x + initialBounds.w / 2;
                    const cy = initialBounds.y + initialBounds.h / 2;
                    // Fix: Use pivot if it exists for initial angle too!
                    let pivotX = cx, pivotY = cy;
                    if (temporaryGroupPivot) {
                        pivotX = temporaryGroupPivot.x;
                        pivotY = temporaryGroupPivot.y;
                    }

                    const radians = Math.atan2(coords.y - pivotY, coords.x - pivotX);
                    const startDegrees = radians * (180 / Math.PI) + 90;

                    setInitialRotation(startDegrees);

                } else if (selectedElementIds.length === 1) {
                    const el = elements.find(e => e.id === selectedElementIds[0]);
                    if (el) {
                        setIsRotating(true);
                        setInitialRotation(el.rotation || 0);
                    }
                }
                e.stopPropagation();
                return;
            }

            // Check for Resize Handle - allow for single or group
            if (handlesActive && targetEl.hasAttribute('data-resize-handle')) {
                const handle = targetEl.getAttribute('data-resize-handle');

                if (selectedElementIds.length > 1 && groupBounds && handle) {
                    // Group Resizing
                    setIsResizing(true);
                    setResizeHandle(handle);
                    setDragStart(coords);

                    // Use visual bounds if group has persistent rotation, otherwise use AABB
                    let resizeBounds = groupBounds;
                    if (persistentGroupRotation !== 0) {
                        const visualBounds = getRotatedGroupBounds(
                            elements.filter(el => selectedElementIds.includes(el.id)),
                            persistentGroupRotation
                        );
                        if (visualBounds) {
                            resizeBounds = {
                                ...groupBounds,
                                ...visualBounds
                            } as any;
                        }
                    }
                    initialResizeStateRef.current = resizeBounds;

                    // Snapshot initial states
                    initialGroupElements.current = elements.filter(el => selectedElementIds.includes(el.id));
                }
                else if (selectedElementIds.length === 1) {
                    const el = elements.find(e => e.id === selectedElementIds[0]);
                    if (handle && el) {
                        setIsResizing(true);
                        setResizeHandle(handle);
                        setDragStart(coords);

                        let { x, y, w, h } = el;
                        // For Grid, resize using the bounding box, not the single cell
                        if (el.type === 'grid' && el.gridConfig) {
                            const bounds = getElementBounds(el);
                            w = bounds.w;
                            h = bounds.h;
                        }

                        initialResizeStateRef.current = { x, y, w, h, flip: el.flip, rotation: el.rotation };
                    }
                }
                e.stopPropagation();
                return;
            }

            if (clickedId) {
                let newSelection = selectedElementIds;

                // If the cursor is over any already-selected element (rotation-aware,
                // skipping hidden/locked layers), keep the selection so a drag moves it —
                // single or multi — instead of grabbing whatever sits on top. For a single
                // selection, also arm plain-click cycling through the overlapping stack.
                const noModifier = !e.shiftKey && !e.ctrlKey && !e.metaKey;
                let keepSelection = false;
                if (noModifier && selectedElementIds.length >= 1) {
                    const stack = hitTestPoint(coords, elements, template.layers, nodes, currentNodeId);
                    const stackIds = stack.map(el => el.id);
                    if (stackIds.some(id => selectedElementIds.includes(id))) {
                        keepSelection = true;
                        // No tap-cycling on touch: long-press opens the select-under menu instead,
                        // and the second tap of a double-tap must not move the selection.
                        if (selectedElementIds.length === 1 && stackIds.length >= 2 && !isTouch) {
                            clickCycleStackRef.current = stackIds;
                        }
                    }
                }

                if (e.shiftKey) {
                    // Over an overlapping stack, shift-click cycles WHICH stack member is part
                    // of the multi-selection: first click adds the topmost; repeated clean
                    // clicks swap it for the next one down (handled on mouseup); past the
                    // bottom it is removed. A shift-drag with a member selected moves the
                    // whole selection without cycling.
                    const stackIds = hitTestPoint(coords, elements, template.layers, nodes, currentNodeId).map(el => el.id);
                    const member = stackIds.length >= 2 ? stackIds.find(id => selectedElementIds.includes(id)) : undefined;
                    if (stackIds.length >= 2 && member) {
                        shiftCycleRef.current = { stackIds, member };
                        // Keep the selection: drag moves it, a clean click swaps on mouseup.
                    } else if (stackIds.length >= 2) {
                        newSelection = [...selectedElementIds, stackIds[0]];
                    } else {
                        newSelection = selectedElementIds.includes(clickedId)
                            ? selectedElementIds.filter(id => id !== clickedId)
                            : [...selectedElementIds, clickedId];
                    }
                } else if (keepSelection) {
                    // Keep the current selection: a drag moves it, a plain click cycles.
                } else if (!selectedElementIds.includes(clickedId)) {
                    newSelection = [clickedId];
                }

                const initialPos: Record<string, { x: number, y: number }> = {};
                onSelectElements(newSelection);
                elements.forEach(el => {
                    if (newSelection.includes(el.id)) {
                        initialPos[el.id] = { x: el.x, y: el.y };
                    }
                });
                // Ctrl/Cmd: the copies are made once the press turns into a drag (handleMouseMove).
                pendingCloneRef.current = (e.ctrlKey || e.metaKey) ? newSelection : null;
                cloneDragRef.current = null;

                setInitialPositions(initialPos);

                // Fix: Snapshot pivot loop
                initialGroupPivotRef.current = temporaryGroupPivot;

                setIsDragging(true);
                setDragStart(coords);
                return;
            }

            // Start Marquee Selection
            onSelectElements([]);
            setIsSelecting(true);
            setDragStart(coords);
            setSelectionBox({ x: coords.x, y: coords.y, w: 0, h: 0 });
        }
    };

    const handleMouseMove = (e: MouseEvent) => {
        if (captureInteraction && !interaction.current?.isCurrent()) return;
        if (isPanning && panStart && outerContainerRef.current) {
            const dx = e.clientX - panStart.x;
            const dy = e.clientY - panStart.y;
            outerContainerRef.current.scrollLeft = panStart.scrollLeft - dx;
            outerContainerRef.current.scrollTop = panStart.scrollTop - dy;
            return;
        }

        const coords = getMouseCoords(e);
        lastPointerRef.current = coords;

        if (newShapeStart) {
            const constrained = e.ctrlKey || e.metaKey || e.shiftKey;
            setIsConstrained(constrained);
            let start = newShapeStart, current = coords;
            // A press is a tap until the pointer travels the drag threshold from the raw press; the
            // shape snaps only from then on, its start corner first (unless Alt is held just then).
            if (!movedSinceDownRef.current) {
                const press = newShapePressRef.current ?? newShapeStart;
                if (Math.abs(coords.x - press.x) > dragThreshold || Math.abs(coords.y - press.y) > dragThreshold) {
                    movedSinceDownRef.current = true;
                    const settings = snapSettingsFor(e);
                    if (settings) {
                        start = snappedPoint(press, snapPoint(snapTargetsFor([]).targets, press, settings));
                        setNewShapeStart(start);
                    }
                }
            }
            const settings = movedSinceDownRef.current ? snapSettingsFor(e) : null;
            if (settings) {
                // Square/45° constraint: snap the dominant axis only; the constraint derives the other.
                const axes = constrained
                    ? (Math.abs(coords.x - start.x) >= Math.abs(coords.y - start.y) ? { x: true, y: false } : { x: false, y: true })
                    : undefined;
                const r = snapPoint(snapTargetsFor([]).targets, coords, settings, axes);
                current = snappedPoint(coords, r);
                showGuides(r.guides);
            } else showGuides(NO_GUIDES);
            setNewShapeCurrent(current);
            return;
        }

        if (isDraggingPivot) {
            if (!hasSavedHistory.current && (!onEditElements || selectedElementIds.length === 1)) {
                onInteractionStart();
                hasSavedHistory.current = true;
            }

            // Group Pivot Drag (Visual Only)
            if (selectedElementIds.length > 1) {
                setTemporaryGroupPivot({ x: coords.x, y: coords.y });
            }
            // Single Element Pivot Drag (Persistent)
            else if (selectedElementIds.length === 1) {
                // Use IO snapshot to prevent error accumulation
                const initialEl = initialGroupElements.current.find(e => e.id === selectedElementIds[0]);

                if (initialEl) {
                    // Calculate based on INITIAL state + CURRENT mouse position
                    // We want to move the pivot to 'coords'
                    // We want the element to visually stay exactly where it was in the snapshot.

                    // 1. Where was the Top-Left of the element in World Space INITIALLY?
                    let initialPivot = { x: initialEl.x + initialEl.w / 2, y: initialEl.y + initialEl.h / 2 };
                    if (initialEl.transformOrigin) {
                        initialPivot = {
                            x: initialEl.x + initialEl.w * initialEl.transformOrigin.x,
                            y: initialEl.y + initialEl.h * initialEl.transformOrigin.y
                        };
                    }

                    // Initial World Top-Left
                    const worldTL = rotatePoint(initialEl.x, initialEl.y, initialPivot.x, initialPivot.y, initialEl.rotation || 0);

                    // 2. We want to find a NEW (x, y) for the unrotated box such that:
                    // Rotate(newX, newY, Mouse, rotation) == worldTL
                    // So: (newX, newY) = Rotate(worldTL, Mouse, -rotation)

                    const newUnrotatedTL = rotatePoint(worldTL.x, worldTL.y, coords.x, coords.y, -(initialEl.rotation || 0));

                    const newX = newUnrotatedTL.x;
                    const newY = newUnrotatedTL.y;

                    // 3. Transform Origin is relative to this new box
                    const relX = (coords.x - newX) / initialEl.w;
                    const relY = (coords.y - newY) / initialEl.h;

                    updateGeometry(elements.map(item => item.id === initialEl.id ? {
                        ...item,
                        x: newX,
                        y: newY,
                        transformOrigin: { x: relX, y: relY }
                    } : item), ['x', 'y', 'transformOrigin']);
                }
            }
            return;
        }

        if (isSelecting) {
            const x = Math.min(dragStart.x, coords.x);
            const y = Math.min(dragStart.y, coords.y);
            const w = Math.abs(coords.x - dragStart.x);
            const h = Math.abs(coords.y - dragStart.y);
            setSelectionBox({ x, y, w, h });
            return;
        }

        if (isRotating) {
            if (!hasSavedHistory.current) {
                onInteractionStart();
                hasSavedHistory.current = true;
            }

            // Group Rotation
            if (selectedElementIds.length > 1 && initialGroupBoundsRef.current) {
                const initialBounds = initialGroupBoundsRef.current;

                // Use Temporary Pivot if available, else Bounds Center
                let cx = initialBounds.x + initialBounds.w / 2;
                let cy = initialBounds.y + initialBounds.h / 2;
                if (temporaryGroupPivot) {
                    cx = temporaryGroupPivot.x;
                    cy = temporaryGroupPivot.y;
                }

                const radians = Math.atan2(coords.y - cy, coords.x - cx);
                const rawMouseDegrees = radians * (180 / Math.PI) + 90;

                // Calculate Raw Projected Rotation
                // Final = StartGroupRot + (MouseCurrent - MouseStart)
                const startGroupRotation = initialBounds.rotation || 0;
                const rawDelta = rawMouseDegrees - initialRotation;
                let finalRotation = startGroupRotation + rawDelta;

                if (snapToGrid) {
                    // Snap the RESULTING rotation to cardinals
                    const cardinals = [0, 90, 180, 270, 360];
                    const normalized = (finalRotation % 360 + 360) % 360;
                    const closest = cardinals.find(c => Math.abs(c - normalized) < 10);
                    if (closest !== undefined) {
                        finalRotation = closest === 360 ? 0 : closest;
                    }
                } else if (e.shiftKey) {
                    finalRotation = Math.round(finalRotation / 15) * 15;
                }

                // Recalculate Delta based on the Snapped Final Rotation
                const delta = finalRotation - startGroupRotation;

                // Apply rotation to all elements relative to pivot (Group Center or Custom)
                const updatedElements = elements.map(item => {
                    const initial = initialGroupElements.current.find(i => i.id === item.id);
                    if (!initial) return item;

                    // Robust "World Anchor" Rotation Logic
                    // 1. Determine the Element's Anchor Point (Transform Origin) in Initial World Space
                    const ox = initial.transformOrigin ? initial.transformOrigin.x : 0.5;
                    const oy = initial.transformOrigin ? initial.transformOrigin.y : 0.5;

                    const initialAnchorX = initial.x + initial.w * ox;
                    const initialAnchorY = initial.y + initial.h * oy;

                    // 2. Rotate this Anchor Point around the Group Pivot by delta
                    const rotatedAnchor = rotatePoint(initialAnchorX, initialAnchorY, cx, cy, delta);

                    // 3. Calculate new Top-Left (x, y) such that the Anchor lands at rotatedAnchor
                    // x + w * ox = rotatedAnchor.x  =>  x = rotatedAnchor.x - w * ox

                    return {
                        ...item,
                        x: rotatedAnchor.x - initial.w * ox,
                        y: rotatedAnchor.y - initial.h * oy,
                        rotation: (initial.rotation || 0) + delta
                    };
                });
                updateGeometry(updatedElements, ['x', 'y', 'rotation']);
                return;
            }

            // Single Element Rotation
            else if (selectedElementIds.length === 1) {
                const el = elements.find(e => e.id === selectedElementIds[0]);
                if (!el) return;

                // Calculate Center of Rotation (Default Center or Custom TransformOrigin)
                let cx = el.x + el.w / 2;
                let cy = el.y + el.h / 2;

                if (el.transformOrigin) {
                    // Calculate absolute position of transform origin
                    // With CSS transform-origin, the rotation happens around this point.
                    // The 'x' and 'y' of the element define the unrotated top-left.
                    // So this point is stationary relative to the element's position.
                    cx = el.x + el.w * el.transformOrigin.x;
                    cy = el.y + el.h * el.transformOrigin.y;
                }

                // Calculate angle from Pivot to Mouse
                const radians = Math.atan2(coords.y - cy, coords.x - cx);
                let degrees = radians * (180 / Math.PI) + 90; // +90 to align with top handle

                if (snapToGrid) {
                    // Magnetic snap to cardinals (0, 90, 180, 270) with 10 degree threshold
                    const cardinals = [0, 90, 180, 270, 360];
                    const normalized = (degrees % 360 + 360) % 360;
                    const closest = cardinals.find(c => Math.abs(c - normalized) < 10);
                    if (closest !== undefined) {
                        degrees = closest;
                    }
                } else if (e.shiftKey) {
                    degrees = Math.round(degrees / 15) * 15;
                }

                updateGeometry(elements.map(item => item.id === el.id ? { ...item, rotation: degrees } : item), ['rotation']);
                return;
            }
        }

        if (isDragging && Object.keys(initialPositions).length > 0) {
            const rawDx = coords.x - dragStart.x;
            const rawDy = coords.y - dragStart.y;
            // With a mouse, a press is still a click until the pointer passes the threshold: a
            // wobble moves nothing, and mouseup can still cycle the selection. Touch keeps direct
            // manipulation from the first move (a long press reverts it), but snapping still waits
            // for the (tap-slop-sized) threshold below.
            if (!movedSinceDownRef.current) {
                const pastThreshold = Math.abs(rawDx) > dragThreshold || Math.abs(rawDy) > dragThreshold;
                if (!pastThreshold && !isTouch) return;
                if (pastThreshold) movedSinceDownRef.current = true;
            }
            if (!hasSavedHistory.current) {
                onInteractionStart();
                hasSavedHistory.current = true;
            }

            let dragged = elements;
            let startPositions = initialPositions;
            if (pendingCloneRef.current) {
                // A Ctrl/Cmd press became a drag: copy the selection where it stands and drag the
                // copies, leaving the originals in place.
                const sourceIds = pendingCloneRef.current;
                pendingCloneRef.current = null;
                const clonedElements: TemplateElement[] = [];
                const clonePositions: Record<string, { x: number, y: number }> = {};
                elements.forEach(el => {
                    if (sourceIds.includes(el.id)) {
                        // Deep copy specific fields like gridConfig if needed
                        const clone = JSON.parse(JSON.stringify(el)) as TemplateElement;
                        clone.id = Math.random().toString(36).substring(2, 11);
                        clonedElements.push(clone);
                        clonePositions[clone.id] = { x: el.x, y: el.y };
                    }
                });
                appendElements(clonedElements, clonedElements.map(clone => clone.id), true);
                setInitialPositions(clonePositions);
                cloneDragRef.current = { clones: clonedElements, positions: clonePositions };
            }
            const cloneDrag = cloneDragRef.current;
            if (cloneDrag) {
                const rendered = new Set(elements.map(el => el.id));
                dragged = [...elements, ...cloneDrag.clones.filter(clone => !rendered.has(clone.id))];
                startPositions = cloneDrag.positions;
            }

            let dx = rawDx, dy = rawDy, snappedX = false, snappedY = false;
            // Below the drag threshold a touch move is still raw (a wobble must not snap): targets
            // are built and snapping applied only once the press has become a drag.
            const settings = movedSinceDownRef.current ? snapSettingsFor(e) : null;
            if (settings) {
                const session = snapSessionRef.current ?? snapTargetsFor(Object.keys(startPositions));
                session.startBox ??= unionBox(dragged.filter(el => startPositions[el.id])
                    .map(el => elementAabb({ ...el, ...startPositions[el.id] }, nodes, currentNodeId)));
                if (session.startBox) {
                    const r = snapMove(session.targets, { ...session.startBox, x: session.startBox.x + rawDx, y: session.startBox.y + rawDy }, settings);
                    dx += r.dx; dy += r.dy; snappedX = r.snappedX; snappedY = r.snappedY;
                    showGuides(r.guides);
                }
            } else showGuides(NO_GUIDES);

            const updatedElements = dragged.map(el => {
                const start = startPositions[el.id];
                if (!start) return el;
                return { ...el, x: snappedX ? round2(start.x + dx) : start.x + dx, y: snappedY ? round2(start.y + dy) : start.y + dy };
            });
            updateGeometry(updatedElements, ['x', 'y']);

            // Fix: Move custom pivot along with the group
            if (initialGroupPivotRef.current) {
                setTemporaryGroupPivot({
                    x: initialGroupPivotRef.current.x + dx,
                    y: initialGroupPivotRef.current.y + dy
                });
            }
        }
        else if (isResizing && initialResizeStateRef.current && resizeHandle) {
            if (!hasSavedHistory.current) {
                onInteractionStart();
                hasSavedHistory.current = true;
            }

            // Identify Resizing Target (Group or Single)
            const isGroup = selectedElementIds.length > 1;

            let { x: startX, y: startY, w: startW, h: startH, rotation: startRot } = initialResizeStateRef.current;
            const angle = startRot || 0;

            // 1. Calculate Screen Delta
            const screenDx = coords.x - dragStart.x;
            const screenDy = coords.y - dragStart.y;

            // 2. Rotate Delta to Local Space (Unrotate) to align with element axes
            // We rotate by -angle 
            const rad = toRad(-angle);
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            let localDx = screenDx * cos - screenDy * sin;
            let localDy = screenDx * sin + screenDy * cos;

            // 3. Snapping. As for a move, a handle move below the drag threshold is still raw (a
            // wobble must not snap): targets are built and snapping applied only once it is a drag.
            if (!movedSinceDownRef.current && (Math.abs(screenDx) > dragThreshold || Math.abs(screenDy) > dragThreshold)) {
                movedSinceDownRef.current = true;
            }
            const settings = movedSinceDownRef.current ? snapSettingsFor(e) : null;
            // The one element of a single selection, found once per move and shared by the branches below.
            const singleEl = isGroup ? null : elements.find(item => item.id === selectedElementIds[0]);
            // Guides fit a box whose edges stay horizontal/vertical: a right angle, resized about its
            // centre (a group box always is). Only decided while snapping: the off path does no more.
            const guidesFit = !!settings && isRightAngle(angle) && (isGroup || !singleEl?.transformOrigin
                || (singleEl.transformOrigin.x === 0.5 && singleEl.transformOrigin.y === 0.5));
            // Off a right angle the edges are not horizontal/vertical: keep the local-axis grid rounding.
            if (settings && settings.grid && !guidesFit) {
                localDx = Math.round(localDx / settings.grid) * settings.grid;
                localDy = Math.round(localDy / settings.grid) * settings.grid;
            }

            // --- Single Line Resizing ---
            if (singleEl?.type === 'line' && (resizeHandle === 'start' || resizeHandle === 'end')) {
                // (Existing line resize logic preserved below...)
                const elId = selectedElementIds[0];
                const el = singleEl;

                const { flip, rotation } = initialResizeStateRef.current;
                const angle = rotation || 0;
                const cx = startX + startW / 2;
                const cy = startY + startH / 2;

                const startLocal = { x: -startW / 2, y: flip ? startH / 2 : -startH / 2 };
                const endLocal = { x: startW / 2, y: flip ? -startH / 2 : startH / 2 };

                // Absolute Coordinates
                let pStart = rotatePoint(cx + startLocal.x, cy + startLocal.y, cx, cy, angle);
                let pEnd = rotatePoint(cx + endLocal.x, cy + endLocal.y, cx, cy, angle);

                const moving = resizeHandle === 'start' ? pStart : pEnd;
                moving.x += screenDx; moving.y += screenDy;
                if (settings) {
                    const r = snapPoint(snapTargetsFor(selectedElementIds).targets, moving, settings);
                    if (r.snappedX) moving.x = round2(moving.x + r.dx);
                    if (r.snappedY) moving.y = round2(moving.y + r.dy);
                    showGuides(r.guides);
                } else showGuides(NO_GUIDES);

                const newX = Math.min(pStart.x, pEnd.x);
                const newY = Math.min(pStart.y, pEnd.y);
                const newW = Math.abs(pStart.x - pEnd.x);
                const newH = Math.abs(pStart.y - pEnd.y);

                const dxSeg = pEnd.x - pStart.x;
                const dySeg = pEnd.y - pStart.y;
                const newFlip = (dxSeg * dySeg) < 0;

                updateGeometry(elements.map(item => item.id === elId ? {
                    ...item,
                    x: newX, y: newY, w: newW, h: newH,
                    flip: newFlip,
                    rotation: 0
                } : item), ['x', 'y', 'w', 'h', 'flip', 'rotation']);
                return;
            }

            // --- Standard / Group Resizing Logic ---
            const startBox = { x: startX, y: startY, w: startW, h: startH, rotation: angle };
            let resized = computeResizedBox(startBox, resizeHandle, localDx, localDy);
            if (settings && guidesFit) {
                const r = snapResize(snapTargetsFor(selectedElementIds).targets, rightAngleAabb(resized, angle),
                    worldEdgesForHandle(resizeHandle, angle), settings,
                    // Only a lone rect or ellipse snaps square; text, lines, grids, SVGs and groups keep their aspect free.
                    { square: !isGroup && (singleEl?.type === 'rect' || singleEl?.type === 'ellipse') });
                const local = rotateVector(r.dx, r.dy, -angle);
                resized = computeResizedBox(startBox, resizeHandle, localDx + local.x, localDy + local.y);
                if (r.snappedX || r.snappedY) resized = { x: round2(resized.x), y: round2(resized.y), w: round2(resized.w), h: round2(resized.h) };
                showGuides(r.guides);
            } else showGuides(NO_GUIDES);
            const { x: finalX, y: finalY, w: newW, h: newH } = resized;

            if (isGroup) {
                // Apply proportional scaling to all elements
                const scaleX = newW / startW;
                const scaleY = newH / startH;

                const updatedElements = elements.map(el => {
                    const initial = initialGroupElements.current.find(i => i.id === el.id);
                    if (!initial) return el; // Don't touch non-selected

                    // Calculate relative position normalized to old group
                    const relX = (initial.x - startX) / startW;
                    const relY = (initial.y - startY) / startH;
                    // const relW = initial.w / startW; // Not needed for scaling
                    // const relH = initial.h / startH; // Not needed for scaling

                    // Project to new group
                    return {
                        ...el,
                        x: finalX + relX * newW,
                        y: finalY + relY * newH,
                        w: initial.w * scaleX,
                        h: initial.h * scaleY,
                        autoWidth: el.type === 'text' ? false : el.autoWidth
                    };
                });
                updateGeometry(updatedElements, ['x', 'y', 'w', 'h', 'autoWidth']);
            } else {
                // Single Element Update
                const elId = selectedElementIds[0];
                const el = singleEl;
                if (!el) return;

                // Update Grid Config if applicable
                if (el.type === 'grid' && el.gridConfig) {
                    const { cols, gapX, gapY, sourceType, sourceId, dataSliceStart, dataSliceCount, traversalPath } = el.gridConfig;

                    // Recalculate item count to determine row count correctly
                    let items: any[] = [];

                    let roots: string[] = [];
                    if (sourceType === 'current') {
                        if (nodes[currentNodeId]) roots = [currentNodeId];
                    } else if (sourceType === 'specific' && sourceId) {
                        if (nodes[sourceId]) roots = [sourceId];
                    }

                    if (traversalPath && traversalPath.length > 0) {
                        items = traverseGridData(roots, traversalPath, 0, nodes);
                    } else {
                        if (roots.length > 0 && nodes[roots[0]]) {
                            items = nodes[roots[0]].children || [];
                        }
                    }

                    // Apply Slice
                    const start = dataSliceStart || 0;
                    const limit = dataSliceCount;
                    if (start > 0 || limit !== undefined) {
                        const end = limit !== undefined ? start + limit : undefined;
                        items = items.slice(start, end);
                    }

                    const displayCount = items.length > 0 ? items.length : 6;
                    const colCount = Math.max(1, cols || 3);
                    const offset = gridLeadingOffset(el.gridConfig, items, nodes, colCount);
                    const rowCount = Math.max(1, Math.ceil((displayCount + offset) / colCount));

                    // newW is the TOTAL width. Convert to Cell W.
                    // TotalW = cols * cellW + (cols-1)*gap
                    // cellW = (TotalW - (cols-1)*gap) / cols
                    const newCellW = (newW - ((colCount - 1) * (gapX ?? 10))) / colCount;
                    const newCellH = (newH - ((rowCount - 1) * (gapY ?? 10))) / rowCount;

                    updateGeometry(elements.map(item => item.id === elId ? {
                        ...item, x: finalX, y: finalY, w: newCellW, h: newCellH
                    } : item), ['x', 'y', 'w', 'h']);
                } else {
                    updateGeometry(elements.map(item => item.id === elId ? {
                        ...item, x: finalX, y: finalY, w: newW, h: newH,
                        autoWidth: item.type === 'text' ? false : item.autoWidth
                    } : item), ['x', 'y', 'w', 'h', 'autoWidth']);
                }
            }
        }
    };

    const handleMouseUp = (e: MouseEvent) => {
        const owner = interaction.current;
        // The gesture's snapping ends with its release even when another owner has superseded it.
        endSnap();
        if (captureInteraction && !owner?.isCurrent()) return;
        // Keep this event's owner across synchronous consumer reentrancy.
        const finishInteraction = captureInteraction ? () => owner?.end() : onInteractionEnd;
        if (isRotating && selectedElementIds.length > 1 && initialGroupBoundsRef.current) {
            // Initial relative rotation was 0 for group, so we add to the group's starting rotation
            // Use delta from initial interaction start
            const coords = getMouseCoords(e);
            const initialBounds = initialGroupBoundsRef.current;

            // Consolidate pivot logic: Use custom pivot if available, else bounds center
            let cx = initialBounds.x + initialBounds.w / 2;
            let cy = initialBounds.y + initialBounds.h / 2;
            if (temporaryGroupPivot) {
                cx = temporaryGroupPivot.x;
                cy = temporaryGroupPivot.y;
            }

            // Re-calculate basic angles (same as move)
            const radians = Math.atan2(coords.y - cy, coords.x - cx);
            const rawMouseDegrees = radians * (180 / Math.PI) + 90;

            const startGroupRotation = initialBounds.rotation || 0;
            const rawDelta = rawMouseDegrees - initialRotation;
            let finalRotation = startGroupRotation + rawDelta;

            if (snapToGrid) {
                const cardinals = [0, 90, 180, 270, 360];
                const normalized = (finalRotation % 360 + 360) % 360;
                const closest = cardinals.find(c => Math.abs(c - normalized) < 10);
                if (closest !== undefined) {
                    finalRotation = closest === 360 ? 0 : closest;
                }
            } else if (e.shiftKey) {
                finalRotation = Math.round(finalRotation / 15) * 15;
            }

            const delta = finalRotation - startGroupRotation;

            // CRITICAL FIX: Ensure elements are updated to match this final rotation exactly
            // This prevents stale element state from causing bounding box drift

            const updatedElements = elements.map(item => {
                const initial = initialGroupElements.current.find(i => i.id === item.id);
                if (!initial) return item;

                // 1. Determine the Element's Anchor Point (Transform Origin) in Initial World Space
                const ox = initial.transformOrigin ? initial.transformOrigin.x : 0.5;
                const oy = initial.transformOrigin ? initial.transformOrigin.y : 0.5;

                const initialAnchorX = initial.x + initial.w * ox;
                const initialAnchorY = initial.y + initial.h * oy;

                // 2. Rotate this Anchor Point around the Group Pivot by delta
                const rotatedAnchor = rotatePoint(initialAnchorX, initialAnchorY, cx, cy, delta);

                // 3. Calculate new Top-Left (x, y)
                return {
                    ...item,
                    x: rotatedAnchor.x - initial.w * ox,
                    y: rotatedAnchor.y - initial.h * oy,
                    rotation: (initial.rotation || 0) + delta
                };
            });
            if (onEditElements && !hasSavedHistory.current) { onInteractionStart(); hasSavedHistory.current = true; }
            updateGeometry(updatedElements, ['x', 'y', 'rotation'], true);

            setPersistentGroupRotation(finalRotation);
        }
        setIsRotating(false);
        // setTemporaryGroupPivot(null); // Fix: Don't clear pivot on release, keep it for next rotation
        if (newShapeStart && newShapeCurrent) {
            const constrained = isConstrained || e.ctrlKey || e.metaKey || e.shiftKey;
            const bounds = getConstrainedCreationBounds(newShapeStart, newShapeCurrent, tool, constrained);
            let { x, y, w, h, start, current } = bounds;
            // A tap is judged on the raw press and release, never on the snapped corners: beside two
            // targets those can sit 10 pt apart after a wobble, which is not a shape anyone drew.
            const press = newShapePressRef.current ?? newShapeStart, release = getMouseCoords(e);
            // Up to and including the threshold is a tap, matching the move gate (which snaps only
            // past it) and the gesture hook's tap slop, so no release leaves a raw sliver.
            const isTap = Math.abs(release.x - press.x) <= dragThreshold && Math.abs(release.y - press.y) <= dragThreshold;
            // A tap never builds targets, so guides cannot move it; with Snap on it lands on the grid.
            const tapAt = isTap && snapToGrid && !e.altKey ? { x: gridLine(press.x, gridSize), y: gridLine(press.y, gridSize) } : press;

            // Touch: a tap with a shape tool creates a default-size element at the tap point;
            // text keeps the click-to-type path below.
            if (isTap && isTouch && tool !== 'text' && TOUCH_DEFAULT_SIZE[tool]) {
                ({ w, h } = TOUCH_DEFAULT_SIZE[tool]);
                ({ x, y } = tapAt); start = tapAt;
                current = { x: start.x + w, y: start.y + h };
            } else if (isTap) {
                if (tool === 'text') {
                    onInteractionStart();
                    const layerId = resolveActiveLayerId(template, activeLayerId);
                    const fontSize = parseInt(readBrowserPreference('doctect_last_fontSize') || '16');
                    const newEl: TemplateElement = {
                        id: Math.random().toString(36).substr(2, 9),
                        type: 'text',
                        x: tapAt.x,
                        y: tapAt.y,
                        w: Math.max(10, fontSize * 1), // Width for ~1 char
                        h: Math.max(20, fontSize * 1.5), // Height based on line height
                        rotation: 0,
                        fill: '',
                        fillType: 'solid',
                        stroke: '',
                        strokeWidth: 0,
                        borderStyle: 'solid',
                        opacity: 1,
                        zIndex: nextZIndexInLayer(elements, layerId),
                        layerId,
                        text: '',
                        autoWidth: true,
                        textOverflow: 'clip',
                        textWrap: true,
                        textPadding: { ...ZERO_TEXT_PADDING },
                        fontSize: parseInt(readBrowserPreference('doctect_last_fontSize') || '16'),
                        fontFamily: readBrowserPreference('doctect_last_fontFamily') || 'helvetica',
                        fontWeight: (readBrowserPreference('doctect_last_fontWeight') as 'normal' | 'bold') || 'normal',
                        fontStyle: (readBrowserPreference('doctect_last_fontStyle') as 'normal' | 'italic') || 'normal',
                        textDecoration: (readBrowserPreference('doctect_last_textDecoration') as 'none' | 'underline') || 'none',
                        textColor: readBrowserPreference('doctect_last_textColor') || '#000000',
                        align: (readBrowserPreference('doctect_last_align') as 'left' | 'center' | 'right') || 'center',
                    };
                    appendElements([newEl], [newEl.id]);
                    beginInlineEditing(newEl.id, owner?.handoffToInline());
                }
                setNewShapeStart(null);
                setNewShapeCurrent(null);
                finishInteraction?.(); hasSavedHistory.current = false;
                return;
            }

            // Save history before creating new element
            onInteractionStart();

            const layerId = resolveActiveLayerId(template, activeLayerId);
            let cellW = w;
            let cellH = h;
            let gridConfig = undefined;
            let flip = false;

            if (tool === 'grid') {
                const defaultCols = 3;
                const defaultGap = 10;
                const defaultRows = 2;
                cellW = (w - (defaultCols - 1) * defaultGap) / defaultCols;
                cellH = (h - (defaultRows - 1) * defaultGap) / defaultRows;
                if (cellW < 5) cellW = w;
                if (cellH < 5) cellH = h;

                gridConfig = {
                    cols: defaultCols,
                    gapX: defaultGap,
                    gapY: defaultGap,
                    sourceType: 'current',
                    displayField: 'title',
                    offsetStart: 0
                };
            } else if (tool === 'line') {
                const dx = current.x - start.x;
                const dy = current.y - start.y;
                if ((dx > 0 && dy < 0) || (dx < 0 && dy > 0)) {
                    flip = true;
                }
            }

            const newEl: TemplateElement = {
                id: Math.random().toString(36).substr(2, 9),
                type: tool as any,
                x, y,
                w: tool === 'grid' ? cellW : w,
                h: tool === 'grid' ? cellH : h,
                rotation: 0,
                fill: tool === 'grid' ? '#ffffff' : (tool === 'line' ? '#000000' : (tool === 'text' ? '' : '#e2e8f0')),
                fillType: 'solid',
                stroke: tool === 'text' ? '' : '#000000',
                strokeWidth: tool === 'text' ? 0 : 1,
                borderStyle: 'solid',
                opacity: 1,
                zIndex: nextZIndexInLayer(elements, layerId),
                layerId,
                ...(tool === 'text' ? { text: '' } : {}),
                ...(tool === 'text' || tool === 'grid'
                    ? { textOverflow: 'clip' as const, textWrap: tool === 'text' }
                    : {}),
                ...(tool === 'text' ? { textPadding: { ...ZERO_TEXT_PADDING } } : {}),
                fontSize: parseInt(readBrowserPreference('doctect_last_fontSize') || '16'),
                fontFamily: readBrowserPreference('doctect_last_fontFamily') || 'helvetica',
                fontWeight: (readBrowserPreference('doctect_last_fontWeight') as 'normal' | 'bold') || 'normal',
                fontStyle: (readBrowserPreference('doctect_last_fontStyle') as 'normal' | 'italic') || 'normal',
                textDecoration: (readBrowserPreference('doctect_last_textDecoration') as 'none' | 'underline') || 'none',
                textColor: readBrowserPreference('doctect_last_textColor') || '#000000',
                align: (readBrowserPreference('doctect_last_align') as 'left' | 'center' | 'right') || 'center',
                ...(tool === 'grid' ? { gridConfig: gridConfig as any } : {}),
                flip: flip
            };
            // Pass false for saveHistory because we already called onInteractionStart manually above
            appendElements([newEl], [newEl.id]);
            if (tool === 'text') {
                beginInlineEditing(newEl.id, owner?.handoffToInline());
            }
        } else if (isSelecting && selectionBox) {
            // Marquee (incl. a zero-area click) must respect layers: elements on hidden or
            // locked layers are not selectable, matching hitTestPoint / direct-click behaviour.
            // Untagged / unknown-layer elements stay selectable (legacy safety).
            const layerMap = new Map((template.layers ?? []).map(l => [l.id, l]));
            const ids: string[] = [];
            elements.forEach(el => {
                const layer = el.layerId ? layerMap.get(el.layerId) : undefined;
                if (layer && (layer.visible === false || layer.locked)) return;
                const bounds = getElementBounds(el);
                const elRight = bounds.x + bounds.w;
                const elBottom = bounds.y + bounds.h;
                const selRight = selectionBox.x + selectionBox.w;
                const selBottom = selectionBox.y + selectionBox.h;

                if (bounds.x < selRight && elRight > selectionBox.x && bounds.y < selBottom && elBottom > selectionBox.y) {
                    ids.push(el.id);
                }
            });
            onSelectElements(ids);
        }

        // Clean shift-click on a stack: swap the selected stack member for the next one
        // down; past the bottom, drop it from the selection (deselect state).
        if (tool === 'select' && !movedSinceDownRef.current && shiftCycleRef.current) {
            const { stackIds, member } = shiftCycleRef.current;
            const idx = stackIds.indexOf(member);
            const withoutMember = selectedElementIds.filter(id => id !== member);
            // Next = first stack member below that isn't already selected — appending an
            // already-selected id would duplicate it in the selection (duplicate React keys).
            const next = idx === -1 ? null
                : stackIds.slice(idx + 1).find(id => !withoutMember.includes(id)) ?? null;
            onSelectElements(next ? [...withoutMember, next] : withoutMember);
        }
        shiftCycleRef.current = null;

        // Plain click (no drag past threshold) on an overlapping stack cycles the
        // selection one step down the stack (top -> bottom), wrapping around.
        if (tool === 'select' && !movedSinceDownRef.current && clickCycleStackRef.current && selectedElementIds.length === 1) {
            const stackIds = clickCycleStackRef.current;
            const curIdx = stackIds.indexOf(selectedElementIds[0]);
            if (stackIds.length >= 2 && curIdx !== -1) {
                const nextId = stackIds[(curIdx + 1) % stackIds.length];
                if (nextId !== selectedElementIds[0]) onSelectElements([nextId]);
            }
        }
        clickCycleStackRef.current = null;
        pendingCloneRef.current = null;
        cloneDragRef.current = null;

        finishInteraction?.();
        if (onEditElements) hasSavedHistory.current = false;
        setNewShapeStart(null);
        setNewShapeCurrent(null);
        setIsDragging(false);
        setIsResizing(false);
        setIsRotating(false);
        setIsDraggingPivot(false);
        setIsSelecting(false);
        setIsPanning(false);
        setSelectionBox(null);
        setResizeHandle(null);
        setInitialPositions({});
        initialResizeStateRef.current = null;
        setPanStart(null);
    };

    // Touch mode: one-finger direct manipulation is routed into the mouse handlers above so
    // move/resize/creation reuse the desktop code and the interaction lifecycle unchanged.
    const asMouse = (event: PointerEvent) => event as unknown as MouseEvent;
    const topElementAt = (clientX: number, clientY: number) =>
        hitTestPoint(clientToCanvas(clientX, clientY), elements, template.layers, nodes, currentNodeId)[0];
    // A tap never passes through handleMouseDown, so capture its interaction here the same way,
    // select, and end it like handleMouseUp. With `inline`, authority is instead handed to the
    // returned owner for inline editing (the text-creation pattern): a fresh capture would be
    // refused until the new selection has rendered. Returns null when no interaction was available.
    const selectThroughTap = (ids: string[], inline = false) => {
        let owner: CanvasInteraction | undefined;
        if (captureInteraction) {
            owner = interaction.current = captureInteraction();
            if (!owner) return null;
        }
        onSelectElements(ids);
        const handoff = inline ? owner?.handoffToInline() : undefined;
        onInteractionEnd?.();
        return { inline: handoff };
    };

    const touchHandlers: TouchGestureHandlers = {
        claimDirectDrag: event => {
            if (CREATION_TOOLS.includes(tool)) return true;
            if (tool !== 'select') return false;
            const target = event.target as HTMLElement;
            if (target.closest('[data-resize-handle]')) return singleSelectedTransformable;
            if (selectedElementIds.length === 0) return false;
            const stack = hitTestPoint(clientToCanvas(event.clientX, event.clientY), elements, template.layers, nodes, currentNodeId);
            return stack.some(el => selectedElementIds.includes(el.id));
        },
        // Every touch path that captures an interaction commits an open inline edit first (desktop
        // commits through the blur its mousedown causes; a touch pointerdown is cancelled, so it must
        // not): direct down here, taps/double-taps and long press below.
        onDirectDown: event => { commitInlineEditing(); handleMouseDown(asMouse(event)); },
        onDirectMove: event => handleMouseMove(asMouse(event)),
        onDirectUp: event => handleMouseUp(asMouse(event)),
        // Second finger, OS pointercancel or disable mid-drag: revert like desktop pointercancel.
        onDirectCancel: () => cancelInteraction(),
        onTap: ({ clientX, clientY }) => {
            commitInlineEditing(); // taps inside the editor never reach here (data-touch-gesture-ignore)
            if (tool !== 'select') return; // hand-tool clicks never select on desktop either
            const top = topElementAt(clientX, clientY);
            // Select multiple: a tap toggles the element like a Ctrl/Cmd-click; empty canvas is inert.
            if (multiSelect) { if (top) selectThroughTap(toggleSelection(selectedElementIds, top.id)); return; }
            selectThroughTap(top ? [top.id] : []);
        },
        // A clean press over a selected element is a direct drag that never moved, so it bypasses
        // onTap; with Select multiple on it toggles the element under the finger too, after
        // handleMouseUp has ended the drag's interaction. A handle press is a resize, not a pick.
        onDirectTap: ({ clientX, clientY, target }) => {
            if (!multiSelect || tool !== 'select' || (target as Element | null)?.closest?.('[data-resize-handle]')) return;
            const top = topElementAt(clientX, clientY);
            if (top) selectThroughTap(toggleSelection(selectedElementIds, top.id));
        },
        onDoubleTap: ({ clientX, clientY }) => {
            if (tool !== 'select') return;
            const top = topElementAt(clientX, clientY);
            if (!top || top.type !== 'text') return;
            commitInlineEditing();
            const owner = selectThroughTap([top.id], true);
            if (owner) beginEditing(top, owner.inline);
        },
        // Long press is a select-tool gesture; with a shape tool, or on a resize handle, the finger is
        // a (possibly held) drag.
        canLongPress: ({ target }) => tool === 'select' && !(target as Element | null)?.closest?.('[data-resize-handle]'),
        onLongPress: ({ clientX, clientY }) => {
            if (tool !== 'select') return;
            commitInlineEditing();
            // The menu selects through this owner, as after a desktop right-click.
            if (captureInteraction) interaction.current = captureInteraction();
            openSelectUnderMenuAt(clientX, clientY);
        },
        onPan: (dx, dy) => {
            const outer = outerContainerRef.current;
            if (!outer) return;
            outer.scrollLeft -= dx;
            outer.scrollTop -= dy;
            // A pinch move reports its zoom at the new midpoint before this pan arrives, so the pending
            // zoom target holds the content that was under the new midpoint at the old scroll. Shift it
            // to the content under the previous midpoint, or the zoom's scroll correction undoes the pan.
            const target = zoomTarget.current;
            if (target) { target.cx -= dx / scale; target.cy -= dy / scale; }
        },
        onPinch: (factor, centerX, centerY) => {
            const base = pinchScaleRef.current ?? scale;
            const next = Math.max(0.2, Math.min(10, base * factor));
            pinchScaleRef.current = next;
            zoomAroundClientPoint(centerX, centerY, next);
        },
    };
    const gesture = useTouchGestureActivity();
    useCanvasTouchGestures(outerContainerRef, gesture.track(touchHandlers), isTouch);

    // Quick format bar (touch only): floats over a single selected text/grid element, hidden while a
    // gesture moves the content. A tap commits like any discrete canvas change — its own captured
    // interaction (one history step per tap) through the same helpers a drag uses — unless the
    // target is being edited inline, in which case the patch joins that session and the keyboard
    // stays up; the bar itself never moves focus (see QuickFormatBar).
    const formatTarget = isTouch && selectedElementIds.length === 1
        ? elements.find(el => el.id === selectedElementIds[0] && (el.type === 'text' || el.type === 'grid'))
        : undefined;
    const formatAnchor = useQuickFormatAnchor(outerContainerRef, formatTarget?.id ?? null, !gesture.active, [scale, elements]);
    useKeepEditedElementVisible(outerContainerRef, editingElementId, isTouch);
    // A colour pick streams values (`live`): the interaction captured for its first value is held,
    // in `quickPick`, until the picker closes or the bar unmounts, so a pick is one history step
    // like a drag. A tap captures, patches and ends in one go.
    const quickPick = useRef<{ owner?: CanvasInteraction } | null>(null);
    const finishQuickFormat = (owner?: CanvasInteraction) => {
        if (captureInteraction) owner?.end(); else if (onEditElements) onInteractionEnd?.();
    };
    const applyQuickFormat = (updates: Partial<TemplateElement>, live = false) => {
        if (!formatTarget) return;
        const id = formatTarget.id;
        if (inlineEditing?.elementId === id) { patchInlineSession(inlineEditing, id, updates); return; }
        const next = elements.map(el => el.id === id ? { ...el, ...updates } : el);
        const fields = Object.keys(updates) as (keyof TemplateElement)[];
        const pick = quickPick.current;
        if (live && pick) {
            if (captureInteraction && !pick.owner?.isCurrent()) return; // superseded: the picker's close ends it
            updateGeometry(next, fields);
            return;
        }
        commitInlineEditing(); // a session on another element (legacy path only) must end before a fresh capture orphans it
        const owner = captureInteraction ? (interaction.current = captureInteraction()) : undefined;
        if (captureInteraction && !owner) return;
        if (onEditElements) onInteractionStart();
        updateGeometry(next, fields, true);
        if (live) quickPick.current = { owner }; else finishQuickFormat(owner);
    };
    const endQuickPick = () => {
        const pick = quickPick.current;
        quickPick.current = null;
        if (pick) finishQuickFormat(pick.owner);
    };

    const renderCreationPreview = () => {
        if (!newShapeStart || !newShapeCurrent) return null;

        const bounds = getConstrainedCreationBounds(newShapeStart, newShapeCurrent, tool, isConstrained);
        const { x, y, w, h, start, current } = bounds;

        if (tool === 'line') {
            return (
                <svg className="absolute top-0 left-0 w-full h-full pointer-events-none" style={{ zIndex: 999 }}>
                    <line
                        x1={start.x}
                        y1={start.y}
                        x2={current.x}
                        y2={current.y}
                        stroke="#3b82f6"
                        strokeWidth={2}
                    />
                </svg>
            );
        }

        // Use SVG for precise shape preview
        if (tool === 'triangle') {
            return (
                <svg className="absolute pointer-events-none" style={{ left: x, top: y, width: w, height: h, zIndex: 999, overflow: 'visible' }}>
                    <polygon
                        points={`${w / 2},0 0,${h} ${w},${h}`}
                        fill="rgba(59, 130, 246, 0.2)"
                        stroke="#3b82f6"
                        strokeWidth={2}
                    />
                </svg>
            );
        }

        if (tool === 'ellipse' || tool === 'circle') {
            return (
                <div className="absolute border-2 border-blue-500 bg-blue-500/20"
                    style={{ left: x, top: y, width: w, height: h, zIndex: 999, borderRadius: '50%' }}
                />
            );
        }

        // Default for Rect, Text, Grid
        return (
            <div className="absolute border-2 border-blue-500 bg-blue-500/20"
                style={{ left: x, top: y, width: w, height: h, zIndex: 999 }}
            />
        );
    };

    const containerCursor = tool === 'hand' || isPanning ? (isPanning ? 'grabbing' : 'grab') : (tool === 'select' ? 'default' : 'crosshair');

    return (
        <div
            ref={outerContainerRef}
            className={clsx("w-full h-full bg-slate-200 overflow-auto flex relative select-none canvas-scroll-container")}
            style={{ cursor: containerCursor, ...(isTouch ? { touchAction: 'none', WebkitTouchCallout: 'none' } : {}) }}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            // Touch: while the gesture hook owns a finger (pointer capture, pointerup/cancel) a
            // mouseleave is Chrome's hover re-evaluation after the drag changed the layout, not the
            // pointer leaving — a cancelled pointerdown suppresses compat mouse clicks, not mouse
            // boundary events. A real mouse on a touch form factor still ends its drag on leave.
            onMouseLeave={isTouch ? e => { if (!gesture.directDrag.current) handleMouseUp(e); } : handleMouseUp}
            onPointerCancel={isTouch ? e => { if (e.pointerType !== 'touch') cancelInteraction(); } : cancelInteraction}
            onContextMenu={handleContextMenu}
        >
            {/* Inner container wrapper to handle centering vs scrolling. CANVAS_CONTENT_ATTR marks it for
                the phone touch CSS, which pads only this wrapper (not the select-under menu beside it). */}
            <div {...{ [CANVAS_CONTENT_ATTR]: '' }} className={isTouch ? 'm-auto p-4 min-w-fit min-h-fit' : 'm-auto p-12 min-w-fit min-h-fit'}>
                <ReadOnlyPagePreview
                    ref={containerRef}
                    testId="editor-canvas"
                    className="shadow-lg"
                    template={template}
                    elements={elements}
                    nodes={nodes}
                    currentNodeId={currentNodeId}
                    scale={scale}
                    textLayoutSession={textLayoutSession}
                    greyscalePreview={greyscalePreview}
                    interactive
                    renderElement={element => (
                        <CanvasElement
                            key={element.id}
                            element={element}
                            selected={selectedElementIds.includes(element.id)}
                            nodes={nodes}
                            currentNodeId={currentNodeId}
                            tool={tool}
                            showHandles={selectedElementIds.includes(element.id) && selectedElementIds.length === 1}
                            onDoubleClick={isTouch ? undefined : () => beginEditing(element)}
                            isEditing={editingElementId === element.id}
                            renderScale={scale}
                            textLayoutSession={textLayoutSession}
                        />
                    )}
                    backgroundOverlay={showGrid ? (
                        <div
                            className="absolute inset-0 pointer-events-none opacity-20"
                            style={{
                                backgroundImage: `radial-gradient(#94a3b8 ${Math.max(0.5, 1.5 / scale)}px, transparent ${Math.max(0.5, 1.5 / scale)}px)`,
                                backgroundSize: `${gridDisplayStep(gridSize, scale)}px ${gridDisplayStep(gridSize, scale)}px`,
                                zIndex: 0,
                            }}
                        />
                    ) : undefined}
                >
                        {/* Group Selection Overlay */}
                        {(() => {
                            let visualBounds = groupBounds;
                            // 1. Rotation Interaction: Use initial snapshot + delta
                            if (isRotating && selectedElementIds.length > 1 && initialGroupBoundsRef.current && initialGroupElements.current.length > 0) {
                                const firstCurrent = elements.find(e => e.id === selectedElementIds[0]);
                                const firstInitial = initialGroupElements.current.find(e => e.id === selectedElementIds[0]);
                                if (firstCurrent && firstInitial) {
                                    // Valid delta calculation based on element update
                                    const delta = (firstCurrent.rotation || 0) - (firstInitial.rotation || 0);

                                    // Rotate the Group Center around the PIVOT by delta
                                    const initial = initialGroupBoundsRef.current;

                                    // Determine Pivot (Same logic as rotation handler)
                                    let cx = initial.x + initial.w / 2;
                                    let cy = initial.y + initial.h / 2;
                                    if (temporaryGroupPivot) {
                                        cx = temporaryGroupPivot.x;
                                        cy = temporaryGroupPivot.y;
                                    }

                                    // Rotate the INITIAL CENTER around the PIVOT
                                    const initialCenter = { x: initial.x + initial.w / 2, y: initial.y + initial.h / 2 };
                                    const newCenter = rotatePoint(initialCenter.x, initialCenter.y, cx, cy, delta);

                                    visualBounds = {
                                        ...initial,
                                        x: newCenter.x - initial.w / 2,
                                        y: newCenter.y - initial.h / 2,
                                        rotation: (initial.rotation || 0) + delta
                                    };
                                }
                            }
                            // 2. Persistent Rotation (Static): Calculate Tight Bounds
                            else if (selectedElementIds.length > 1 && persistentGroupRotation !== 0) {
                                const vb = getRotatedGroupBounds(elements.filter(e => selectedElementIds.includes(e.id)), persistentGroupRotation);
                                if (vb) {
                                    visualBounds = { x: vb.x, y: vb.y, w: vb.w, h: vb.h, rotation: vb.rotation } as any;
                                }
                            }
                            /*
                            else if (selectedElementIds.length > 1 && persistentGroupRotation !== 0) {
                                // around the center of the current AABB, find the bounds of those un-rotated points,
                                // and then rotate that box back.

                                // 1. Current AABB (to find pivot/center)
                                const currentAABB = groupBounds; // Standard AABB of rotated elements
                                if (currentAABB) {
                                    const cx = currentAABB.x + currentAABB.w / 2;
                                    const cy = currentAABB.y + currentAABB.h / 2;

                                    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

                                    const selectedEls = elements.filter(e => selectedElementIds.includes(e.id));

                                    selectedEls.forEach(el => {
                                        // Get corners of the element in world space
                                        const elBounds = getElementBounds(el);
                                        // Element corners (considering its own rotation)
                                        // We need absolute world coordinates of the 4 corners
                                        // Visual Center
                                        const elOx = el.transformOrigin ? el.transformOrigin.x : 0.5;
                                        const elOy = el.transformOrigin ? el.transformOrigin.y : 0.5;
                                        const anchorX = el.x + el.w * elOx;
                                        const anchorY = el.y + el.h * elOy;

                                        // Corners relative to anchor unrotated
                                        // TL: (el.x, el.y)
                                        // Just use rotatePoint for each corner around Anchor
                                        const corners = [
                                            { x: el.x, y: el.y },
                                            { x: el.x + el.w, y: el.y },
                                            { x: el.x + el.w, y: el.y + el.h },
                                            { x: el.x, y: el.y + el.h }
                                        ].map(p => rotatePoint(p.x, p.y, anchorX, anchorY, el.rotation || 0));

                                        // Now Un-Rotate these world corners around the Group Center by -persistentGroupRotation
                                        corners.forEach(p => {
                                            const unrotated = rotatePoint(p.x, p.y, cx, cy, -persistentGroupRotation);
                                            minX = Math.min(minX, unrotated.x);
                                            minY = Math.min(minY, unrotated.y);
                                            maxX = Math.max(maxX, unrotated.x);
                                            maxY = Math.max(maxY, unrotated.y);
                                        });
                                    });

                                    if (minX !== Infinity) {
                                        visualBounds = {
                                            x: minX,
                                            y: minY,
                                            w: maxX - minX,
                                            h: maxY - minY,
                                            rotation: persistentGroupRotation
                                        };

                                        // Re-center the box?
                                        // The unrotated box is at (minX, minY).
                                        // We rotate it around (cx, cy).
                                        // Wait. We unrotated around (cx, cy).
                                        // So we should rotate the CENTER of the new box around (cx, cy) to find its final position?
                                        // Or does transform: rotate handle it?
                                        // transform: translate(Box.x, Box.y) rotate(R).
                                        // Rotate(R) rotates around the box center (by default 50% 50% or if we set transformOrigin).

                                        // My logic used cx, cy (Center of AABB) as the pivot for unrotation.
                                        // The Unrotated Box has center:
                                        const unrotatedCx = minX + (maxX - minX) / 2;
                                        const unrotatedCy = minY + (maxY - minY) / 2;

                                        // We need to place the Final Box such that its Center is at:
                                        // Rotate(unrotatedCenter, cx, cy, persistentRotation).

                                        const reRotatedCenter = rotatePoint(unrotatedCx, unrotatedCy, cx, cy, persistentGroupRotation);

                                        visualBounds.x = reRotatedCenter.x - visualBounds.w / 2;
                                        visualBounds.y = reRotatedCenter.y - visualBounds.h / 2;
                            */

                            if (selectedElementIds.length > 1 && visualBounds) {
                                const PADDING = 16;
                                const offsetBounds = {
                                    x: visualBounds.x - PADDING / 2,
                                    y: visualBounds.y - PADDING / 2,
                                    w: visualBounds.w + PADDING,
                                    h: visualBounds.h + PADDING,
                                    rotation: visualBounds.rotation
                                };

                                // Calculate Group Pivot relative to Visual Bounds
                                let pivotX = 0.5;
                                let pivotY = 0.5;
                                if (temporaryGroupPivot) {
                                    // Project world pivot into rotated local space of visual bounds?
                                    // Actually SelectionHandles renders pivot based on percentage of bounding box.
                                    // If we are rotating, the box rotates. 
                                    // temporaryGroupPivot is World Coords.

                                    // Unrotate pivot relative to box center to get "local" bounds position?
                                    // No, transformOrigin is relative to the unrotated box top-left.

                                    const cx = visualBounds.x + visualBounds.w / 2;
                                    const cy = visualBounds.y + visualBounds.h / 2;
                                    const r = visualBounds.rotation || 0;

                                    // Unrotate the pivot point to find where it sits in the unrotated box frame
                                    const unrotatedPivot = rotatePoint(temporaryGroupPivot.x, temporaryGroupPivot.y, cx, cy, -r);

                                    // Fix: Calculate relative to OFFSET BOUNDS (Padded), which is what SelectionHandles uses
                                    pivotX = (unrotatedPivot.x - offsetBounds.x) / offsetBounds.w;
                                    pivotY = (unrotatedPivot.y - offsetBounds.y) / offsetBounds.h;
                                }

                                return (
                                    <>
                                        <div
                                            className="absolute border border-blue-500 pointer-events-none"
                                            style={{
                                                left: 0,
                                                top: 0,
                                                width: offsetBounds.w,
                                                height: offsetBounds.h,
                                                transform: `translate(${offsetBounds.x}px, ${offsetBounds.y}px) rotate(${offsetBounds.rotation || 0}deg)`,
                                                zIndex: 9999
                                            }}
                                        />
                                        <div style={{
                                            position: 'absolute',
                                            left: 0,
                                            top: 0,
                                            width: offsetBounds.w,
                                            height: offsetBounds.h,
                                            transform: `translate(${offsetBounds.x}px, ${offsetBounds.y}px) rotate(${offsetBounds.rotation || 0}deg)`,
                                            zIndex: 10000,
                                            pointerEvents: 'none' // Let clicks pass through to container, handles capture events themselves
                                        }}>
                                            <SelectionHandles element={{
                                                ...visualBounds,
                                                ...offsetBounds,
                                                id: 'group-handles',
                                                type: 'group',
                                                transformOrigin: { x: pivotX, y: pivotY }
                                            } as any} touchScale={isTouch ? scale : undefined} />
                                        </div>
                                    </>
                                );
                            }
                            return null;
                        })()}

                        {inlineEditing && (() => {
                            const el = elements.find(e => e.id === inlineEditing.elementId);
                            // Overlay calls finish then switch synchronously on Escape.
                            // Only an admitted finish may switch tools after ending its owner.
                            let canSwitchToSelect = false;
                            if (el && el.type === 'text') {
                                return (
                                    <OverlayTextEditor
                                        key={el.id}
                                        element={el}
                                        onChange={(id, updates) => patchInlineSession(inlineEditing, id, updates)}
                                        onFinish={() => {
                                            canSwitchToSelect = !captureInteraction || !!inlineEditing.owner?.isCurrent();
                                            finishInlineEditing(inlineEditing);
                                        }}
                                        onSwitchToSelect={() => {
                                            if (canSwitchToSelect) onSwitchToSelect?.();
                                            canSwitchToSelect = false;
                                        }}
                                    />
                                );
                            }
                            return null;
                        })()}

                        {/* Hover highlight for the select-under menu: outlines the element the
                            hovered menu entry refers to, so stacked entries are tellable apart. */}
                        {selectUnderMenu && menuHoverId && (() => {
                            const el = elements.find(e => e.id === menuHoverId);
                            if (!el) return null;
                            const bounds = getElementBounds(el);
                            return (
                                <div
                                    data-testid="menu-hover-highlight"
                                    className="absolute pointer-events-none z-[101]"
                                    style={{
                                        left: 0,
                                        top: 0,
                                        width: bounds.w,
                                        height: bounds.h,
                                        transform: `translate(${el.x}px, ${el.y}px) rotate(${el.rotation || 0}deg)`,
                                        transformOrigin: el.transformOrigin ? `${el.transformOrigin.x * bounds.w}px ${el.transformOrigin.y * bounds.h}px` : 'center'
                                    }}
                                >
                                    <div className="absolute -inset-1 border-2 border-dashed border-indigo-500 rounded-md bg-indigo-500/10" />
                                </div>
                            );
                        })()}

                        {/* Selection Overlay - Rendered on top to prevent occlusion */}
                        {selectedElementIds.map(id => {
                            const el = elements.find(e => e.id === id);
                            if (!el) return null;
                            const bounds = getElementBounds(el);

                            // Lines don't use the standard box, they handle their own selection visual via handles
                            const showBorder = el.type !== 'line';

                            return (
                                <div
                                    key={id}
                                    className="absolute pointer-events-none z-[100]"
                                    style={{
                                        left: 0,
                                        top: 0,
                                        width: bounds.w,
                                        height: bounds.h,
                                        transform: `translate(${el.x}px, ${el.y}px) rotate(${el.rotation || 0}deg)`,
                                        transformOrigin: el.transformOrigin ? `${el.transformOrigin.x * bounds.w}px ${el.transformOrigin.y * bounds.h}px` : 'center'
                                    }}
                                >
                                    {/* Selection Border (4px padded, rounded) */}
                                    {showBorder && (
                                        <div className="absolute -inset-1 border border-blue-500 rounded-md" />
                                    )}

                                    {/* Handles (Use existing component, it has pointer-events-auto).
                                        Suppressed when the element's layer is locked or hidden — a
                                        locked/hidden element is selectable via the panel but not editable. */}
                                    {selectedElementIds.length === 1 && isElementTransformable(el) && <SelectionHandles element={el} touchScale={isTouch ? scale : undefined} />}
                                </div>
                            );
                        })}

                        <SnapGuides guides={guides} scale={scale} touch={isTouch}
                            pointer={isTouch ? lastPointerRef.current : null} width={template.width} height={template.height} />
                        {renderCreationPreview()}

                        {isSelecting && selectionBox && (
                            <div className="absolute border border-blue-500 bg-blue-500/10 z-[1000]"
                                style={{
                                    left: selectionBox.x, top: selectionBox.y, width: selectionBox.w, height: selectionBox.h, pointerEvents: 'none'
                                }}
                            />
                        )}
                </ReadOnlyPagePreview>
            </div>

            {formatTarget && formatAnchor && !gesture.active && (
                <QuickFormatBar element={formatTarget} anchor={formatAnchor} onChange={updates => applyQuickFormat(updates)}
                    onPickChange={updates => applyQuickFormat(updates, true)} onPickEnd={endQuickPick} />
            )}

            {selectUnderMenu && (
                <SelectUnderMenu
                    position={{ x: selectUnderMenu.x, y: selectUnderMenu.y }}
                    items={selectUnderMenu.stack.map(el => ({
                        element: el,
                        layerName: template.layers?.find(l => l.id === el.layerId)?.name ?? '—',
                    }))}
                    selectedIds={selectedElementIds}
                    onSelect={(id, additive) => {
                        // The owner captured when the menu opened is ended by any mouseup that reaches
                        // handleMouseUp (the right button's own, or the compat mouseup of a row tap),
                        // so re-capture here or the selection never reaches the incremental editor.
                        if (captureInteraction && !interaction.current?.isCurrent()) interaction.current = captureInteraction();
                        // Shift-click toggles; a pick while touch Select multiple is on only ever adds.
                        if (additive) {
                            onSelectElements(toggleSelection(selectedElementIds, id));
                        } else if (multiSelect) {
                            onSelectElements(addToSelection(selectedElementIds, id));
                        } else {
                            onSelectElements([id]);
                        }
                    }}
                    onHover={setMenuHoverId}
                    onClose={() => { setSelectUnderMenu(null); setMenuHoverId(null); }}
                />
            )}
        </div>
    );
};

/** Width and drag arithmetic for the agent conversation column. */

export const DEFAULT_CONVERSATION_WIDTH = 900;
export const CONVERSATION_WIDTH_LIMITS = { min: 320, max: 4000 } as const;
/** Keyboard resize step in column width px (each edge moves half). */
export const CONVERSATION_WIDTH_STEP = 20;
/** How close to the pane width a drag snaps to the full-width (fitted) state. */
export const CONVERSATION_FIT_SNAP = 4;

export type ConversationWidthSide = "left" | "right";

export interface ConversationWidthState {
  /** Column width in px when `fit` is false. */
  width: number;
  /** The column fills the stream's content box. */
  fit: boolean;
}

export interface ConversationPaneMetrics {
  /** The stream's client width (its content and padding, excluding a scrollbar). */
  paneWidth: number;
  /** The stream's content box width, the widest a row can be. */
  available: number;
  paddingLeft: number;
  paddingRight: number;
  /** The navigation gutter reserved on the right (`--nav-size`). */
  navSize: number;
}

export interface ConversationColumnGeometry {
  width: number;
  /** Left edge relative to the stream's border box. */
  left: number;
  /** Right edge relative to the stream's border box. */
  right: number;
}

export function clampConversationWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_CONVERSATION_WIDTH;
  return Math.round(Math.min(CONVERSATION_WIDTH_LIMITS.max, Math.max(CONVERSATION_WIDTH_LIMITS.min, width)));
}

export function conversationColumnWidth(state: ConversationWidthState, available: number): number {
  const max = Math.max(0, available);
  if (state.fit) return max;
  return Math.min(clampConversationWidth(state.width), max);
}

/** State for a target width, snapping to the fitted state at the pane width. */
function stateForWidth(width: number, available: number): ConversationWidthState {
  const max = Math.max(0, available);
  if (max <= 0) return { width: clampConversationWidth(width), fit: false };
  if (width >= max - CONVERSATION_FIT_SNAP) return { width: Math.round(max), fit: true };
  const min = Math.min(CONVERSATION_WIDTH_LIMITS.min, max);
  const next = Math.round(Math.max(min, Math.min(CONVERSATION_WIDTH_LIMITS.max, width)));
  if (next >= max - 0.5) return { width: Math.round(max), fit: true };
  return { width: next, fit: false };
}

export function resizeConversationFromPointer({
  side,
  startX,
  clientX,
  startWidth,
  available,
}: {
  side: ConversationWidthSide;
  startX: number;
  clientX: number;
  /** Column width when the drag began. */
  startWidth: number;
  available: number;
}): ConversationWidthState {
  const outward = side === "right" ? clientX - startX : startX - clientX;
  return stateForWidth(startWidth + outward * 2, available);
}

export function stepConversationWidth(
  state: ConversationWidthState,
  side: ConversationWidthSide,
  key: "ArrowLeft" | "ArrowRight",
  available: number,
): ConversationWidthState {
  const outward = side === "left" ? key === "ArrowLeft" : key === "ArrowRight";
  if (outward && state.fit) return state;
  const current = conversationColumnWidth(state, available);
  return stateForWidth(current + (outward ? CONVERSATION_WIDTH_STEP : -CONVERSATION_WIDTH_STEP), available);
}

export function minimumConversationWidth(): ConversationWidthState {
  return { width: CONVERSATION_WIDTH_LIMITS.min, fit: false };
}

export function resetConversationWidth(): ConversationWidthState {
  return { width: DEFAULT_CONVERSATION_WIDTH, fit: false };
}

export function conversationWidthCanResize(available: number): boolean {
  return available > CONVERSATION_WIDTH_LIMITS.min;
}

interface ConversationPaneStyle {
  paddingLeft: string;
  paddingRight: string;
  getPropertyValue?: (property: string) => string;
}

export function conversationPaneMetrics(
  stream: Pick<HTMLElement, "clientWidth">,
  style: ConversationPaneStyle = getComputedStyle(stream as HTMLElement),
): ConversationPaneMetrics {
  const paneWidth = stream.clientWidth;
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const nav = parseFloat(style.getPropertyValue?.("--nav-size") ?? "") || Math.max(0, paddingRight - paddingLeft);
  return {
    paneWidth,
    available: Math.max(0, paneWidth - paddingLeft - paddingRight),
    paddingLeft,
    paddingRight,
    navSize: nav,
  };
}

/**
 * Where `.stream > *` actually lands: rows are centred across the pane while they fit
 * beside the navigation gutter, then pinned to the content box's right edge.
 */
export function conversationColumnGeometry(
  state: ConversationWidthState,
  metrics: ConversationPaneMetrics,
): ConversationColumnGeometry {
  const width = conversationColumnWidth(state, metrics.available);
  const marginRight = Math.max(0, (metrics.available - width - metrics.navSize) / 2);
  const marginLeft = Math.max(0, metrics.available - width - marginRight);
  const left = metrics.paddingLeft + marginLeft;
  return { width, left, right: left + width };
}

/** Width of each handle's hover/drag strip in px. */
export const CONVERSATION_HANDLE_HIT = 12;
/** Gap between the column edge and each handle strip; the centred pill then clears the text. */
export const CONVERSATION_HANDLE_GAP = 8;

export interface ConversationWidthHandleGeometry {
  /** Left edge of the left handle's strip relative to the stream's border box. */
  left: number;
  /** Left edge of the right handle's strip relative to the stream's border box. */
  right: number;
}

/**
 * Handle strips sit in the outer gutters with a gap from the column text. Near the pane
 * edges they slide back against the column; on the right they stay inside the content box
 * rather than overlapping the turn rail.
 */
export function conversationWidthHandleGeometry(
  column: ConversationColumnGeometry,
  metrics: ConversationPaneMetrics,
  hit = CONVERSATION_HANDLE_HIT,
  gap = CONVERSATION_HANDLE_GAP,
): ConversationWidthHandleGeometry {
  const left = Math.max(0, column.left - hit - gap);
  const contentRight = metrics.paneWidth - metrics.paddingRight;
  const right = column.right + gap + hit <= contentRight ? column.right + gap : column.right - hit;
  return { left, right };
}

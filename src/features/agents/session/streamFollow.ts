type Position = { top: number; stick: boolean; from?: number };
type Intent = "open" | "send" | "up" | "manual" | { end: number } | null;

/** Each conversation keeps its reading position. Input and layout history only live while mounted. */
export function createStreamFollow(key: string, positions: Map<string, Position>, loading: boolean) {
  let position = positions.get(key) ?? { top: 0, stick: true };
  let intent: Intent = loading && position.stick ? "open" : null;
  let contentHeight = 0;
  let viewHeight = 0;

  function save(top: number, stick = position.stick, from?: number) {
    position = { top, stick, ...(!stick && from !== undefined && { from }) };
    positions.set(key, position);
  }

  function resume(el: HTMLElement, reason: "send" | null = null) {
    intent = reason;
    save(el.scrollTop, true);
  }

  function measure(el: HTMLElement, slack: number) {
    const content = el.scrollHeight - slack;
    const view = el.clientHeight;
    const changed = content !== contentHeight || view !== viewHeight;
    contentHeight = content;
    viewHeight = view;
    return changed;
  }

  return {
    get position() {
      return position;
    },
    save,
    resume,
    measure,
    resetLayout() {
      contentHeight = viewHeight = 0;
    },
    resetInput(manual = false) {
      intent = manual ? "manual" : null;
    },
    release(top: number) {
      // Release on input. A chunk may arrive before the browser moves the viewport.
      intent = "up";
      save(top, false);
    },
    towardEnd(el: HTMLElement, pixels: number) {
      const end = el.scrollHeight - el.clientHeight;
      // WebKit can clamp a wheel step to the previous frame's end. A step that
      // covers the gap requests following even if that offset is already stale.
      if (end - el.scrollTop <= Math.max(1, pixels)) resume(el);
      else intent = { end };
    },
    canFollowGrowth(el: HTMLElement) {
      return position.stick && (intent === "send" || el.scrollTop === position.top);
    },
    /** Decide before adjusting the reading anchor or writing a new scroll offset. */
    onScroll(el: HTMLElement, slack: number, scrollbar: boolean) {
      const resized = measure(el, slack);
      const { top, stick } = position;
      if (intent === "up") return false;
      const input = intent;
      const previousEnd = typeof input === "object" ? input?.end : undefined;
      if (input === "manual" || previousEnd !== undefined) intent = null;

      const end = el.scrollHeight - el.clientHeight;
      const reached = Math.min(end, previousEnd ?? end) - el.scrollTop <= 1;
      if (el.scrollTop > top && reached) return true;
      if (!stick) return false;
      // Our own scroll event can arrive after another chunk has grown the reply.
      if (el.scrollTop === top) return true;
      if (scrollbar || input === "manual") return false;
      // Opening and sending own the offset through WebKit's temporary layout clamps.
      return input === "open" || input === "send" || resized || (reached && Math.abs(el.scrollTop - top) <= 1);
    },
  };
}

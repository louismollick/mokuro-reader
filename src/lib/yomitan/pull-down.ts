/** How far a finger moves before the gesture is read as a pull, a scroll or a sideways swipe. */
export const PULL_SLOP = 8;
/**
 * A finger that rests this long before moving is a long press: its drag extends a text selection.
 * Timed, because a selection inside the glossary's shadow root can't be seen from outside.
 */
export const LONG_PRESS_MS = 400;

interface PullHandlers {
  /** The pull began: `y` is where it counts from, `time` when the finger landed. */
  onStart: (y: number, time: number) => void;
  /** `y` never goes above where the pull began: moving back up undoes it, and no more. */
  onMove: (y: number) => void;
  onEnd: (y: number, time: number) => void;
  onCancel: () => void;
}

/**
 * Lets a finger pull a bottom sheet down from anywhere on its `scroller`, as long as there is
 * nothing above to scroll back to. Everything else stays the browser's: taps (nothing happens
 * before `PULL_SLOP`), scrolling, long-press text selection, and all mouse input. Returns a
 * cleanup.
 *
 * Touch events, not pointer events: only `preventDefault` on a touchmove can take a gesture from
 * the native scroll once its direction is known.
 */
export function pullDown(scroller: HTMLElement, handlers: PullHandlers): () => void {
  const attached = new AbortController();
  /** The finger that may still pull; null once the gesture turned out to be something else. */
  let start: { x: number; y: number; time: number } | null = null;
  let pulling = false;
  let touch = new AbortController();

  function finish(end?: { y: number; time: number }) {
    touch.abort();
    start = null;
    if (!pulling) return;
    pulling = false;
    if (end) handlers.onEnd(end.y, end.time);
    else handlers.onCancel();
  }

  function handleStart(event: TouchEvent) {
    finish();
    if (event.touches.length !== 1 || !event.target || scroller.scrollTop > 0) return;
    const { clientX: x, clientY: y } = event.touches[0];
    start = { x, y, time: event.timeStamp };
    // On the touched element itself: a view that swaps mid-pull removes it, and its touchend then
    // no longer bubbles to the scroller.
    touch = new AbortController();
    const { signal } = touch;
    (event.target as HTMLElement).addEventListener(
      'touchend',
      (event) =>
        finish({
          y: Math.max(event.changedTouches[0].clientY, y + PULL_SLOP),
          time: event.timeStamp
        }),
      { signal }
    );
    event.target.addEventListener('touchcancel', () => finish(), { signal });
  }

  function handleMove(event: TouchEvent) {
    if (!start) return;
    const { clientX: x, clientY: y } = event.touches[0];
    if (!pulling) {
      const dx = Math.abs(x - start.x);
      const dy = y - start.y;
      if (Math.max(dx, Math.abs(dy)) < PULL_SLOP) return;
      const longPress = event.timeStamp - start.time >= LONG_PRESS_MS;
      if (dy <= dx || longPress) {
        start = null;
        return;
      }
      pulling = true;
      handlers.onStart(start.y + PULL_SLOP, start.time);
    }
    if (event.cancelable) event.preventDefault();
    handlers.onMove(Math.max(y, start.y + PULL_SLOP));
  }

  /**
   * At the top, only finger-up scrolls stay native. Chrome sometimes starts a scroll without
   * asking (its first touchmove is not `cancelable`), which `preventDefault` alone can't stop.
   * Safari doesn't know `pan-down`, ignores it, and always asks.
   */
  function updateTouchAction() {
    scroller.style.touchAction = scroller.scrollTop > 0 ? '' : 'pan-down';
  }
  updateTouchAction();

  const { signal } = attached;
  scroller.addEventListener('scroll', updateTouchAction, { passive: true, signal });
  scroller.addEventListener('touchstart', handleStart, { passive: true, signal });
  scroller.addEventListener('touchmove', handleMove, { passive: false, signal });
  return () => {
    attached.abort();
    scroller.style.touchAction = '';
    finish();
  };
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_PRESS_MS, pullDown } from './pull-down';

describe('pullDown', () => {
  let scroller: HTMLElement;
  let button: HTMLElement;
  let stop: () => void;
  const handlers = { onStart: vi.fn(), onMove: vi.fn(), onEnd: vi.fn(), onCancel: vi.fn() };

  /** Fires a one-finger touch event on `button`; returns whether the browser may act on it. */
  function touch(type: string, x: number, y: number, time: number, fingers = 1) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const point = { clientX: x, clientY: y };
    Object.defineProperties(event, {
      touches: { value: type === 'touchend' ? [] : Array(fingers).fill(point) },
      changedTouches: { value: [point] },
      timeStamp: { value: time }
    });
    return button.dispatchEvent(event);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '<div><button>漫</button></div>';
    scroller = document.querySelector('div')!;
    button = document.querySelector('button')!;
    stop = pullDown(scroller, handlers);
  });
  afterEach(() => stop());

  it('pulls from a button when the finger moves down at the top', () => {
    touch('touchstart', 10, 100, 0);
    expect(touch('touchmove', 10, 150, 50)).toBe(false);
    touch('touchend', 10, 160, 60);
    expect(handlers.onStart).toHaveBeenCalledWith(108, 0);
    expect(handlers.onMove).toHaveBeenCalledWith(150);
    expect(handlers.onEnd).toHaveBeenCalledWith(160, 60);
  });

  it.each([
    ['a tap that wobbles', 12, 105, 50, 0],
    ['a finger-up scroll', 10, 50, 50, 0],
    ['a sideways swipe', 90, 130, 50, 0],
    ['content that can still scroll back', 10, 150, 50, 20],
    ['a drag after a long press', 10, 150, LONG_PRESS_MS, 0]
  ])('leaves %s to the browser', (_, x, y, time, scrollTop) => {
    scroller.scrollTop = scrollTop;
    touch('touchstart', 10, 100, 0);
    expect(touch('touchmove', x, y, time)).toBe(true);
    touch('touchend', x, y, time + 10);
    expect(handlers.onStart).not.toHaveBeenCalled();
    expect(handlers.onEnd).not.toHaveBeenCalled();
  });

  it('leaves a scroll that reaches the top mid-gesture to the browser', () => {
    scroller.scrollTop = 20;
    touch('touchstart', 10, 100, 0);
    scroller.scrollTop = 0;
    expect(touch('touchmove', 10, 150, 50)).toBe(true);
    expect(handlers.onStart).not.toHaveBeenCalled();
  });

  it('moving back up undoes the pull and no more', () => {
    touch('touchstart', 10, 100, 0);
    touch('touchmove', 10, 150, 50);
    touch('touchmove', 10, 40, 90);
    touch('touchend', 10, 40, 100);
    expect(handlers.onMove).toHaveBeenLastCalledWith(108);
    expect(handlers.onEnd).toHaveBeenCalledWith(108, 100);
  });

  it('ends the pull when the touched element was removed under the finger', () => {
    touch('touchstart', 10, 100, 0);
    touch('touchmove', 10, 150, 50);
    button.remove();
    touch('touchend', 10, 150, 60);
    expect(handlers.onEnd).toHaveBeenCalledOnce();
  });

  it('cancels the pull when a second finger lands', () => {
    touch('touchstart', 10, 100, 0);
    touch('touchmove', 10, 150, 50);
    touch('touchstart', 10, 150, 60, 2);
    expect(handlers.onCancel).toHaveBeenCalledOnce();
  });
});

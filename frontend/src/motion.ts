import { useEffect, useRef, useState } from "react";

const reducedMotion = () =>
  typeof window !== "undefined" &&
  !!window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 数字补间：挂载/数值变化时从上一值滚到目标值（easeOutCubic）。
 *  系统开了「减少动态效果」就直接给终值，不做动画。 */
export function useCountUp(target: number, duration = 700) {
  const [value, setValue] = useState(() => (reducedMotion() ? target : 0));
  const fromRef = useRef(reducedMotion() ? target : 0);

  useEffect(() => {
    if (reducedMotion() || !Number.isFinite(target)) {
      setValue(target);
      fromRef.current = target;
      return;
    }
    const from = fromRef.current;
    const delta = target - from;
    if (Math.abs(delta) < 1e-9) {
      setValue(target);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      setValue(from + delta * eased);
      if (p < 1) raf = requestAnimationFrame(step);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, duration]);

  return value;
}

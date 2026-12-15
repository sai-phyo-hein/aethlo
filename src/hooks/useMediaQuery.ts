import { useEffect, useState } from "react";

/** True while the CSS media query matches; follows changes (resize, rotate). */
export function useMediaQuery(query: string): boolean {
  const get = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query).matches : false);
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** Phones: the plan panel becomes a bottom sheet, the chat list an overlay. */
export const MOBILE_QUERY = "(max-width: 767px)";
/** Wide screens: the plan panel sits beside the chat instead of over it. */
export const WIDE_QUERY = "(min-width: 1024px)";

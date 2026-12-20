import { useSyncExternalStore } from "react";

const phoneQuery = "(max-width: 640px)";

export function isPhoneLayout() {
  return window.matchMedia(phoneQuery).matches;
}

function subscribe(update: () => void) {
  const media = window.matchMedia(phoneQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

// Keep server markup deterministic. Rotation should update the controls,
// never reset the user's selected date, view or calculation settings.
export function usePhoneLayout() {
  return useSyncExternalStore(subscribe, isPhoneLayout, () => false);
}

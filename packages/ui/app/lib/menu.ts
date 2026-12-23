import { useState } from "react";

const STORAGE_KEY = "nestrix.menuCollapsed";

/** Whether the section menu shows only its icons; remembered in this browser when it can be. */
export function useMenuCollapsed(): [boolean, (collapsed: boolean) => void] {
  const [collapsed, set] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  return [
    collapsed,
    (next) => {
      set(next);
      try {
        if (next) localStorage.setItem(STORAGE_KEY, "1");
        else localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Not remembered; it still works for this page.
      }
    },
  ];
}

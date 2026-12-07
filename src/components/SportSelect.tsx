"use client";

import filterStyles from "@/components/AnalyzeFilters.module.css";

export type Sport = "football" | "handball" | "basketball" | "volleyball" | "icehockey" | "tennis";

export function SportSelect({
  value,
  onChange,
  disabled,
}: {
  value: Sport;
  onChange: (s: Sport) => void;
  disabled?: boolean;
}) {
  return (
    <label className={filterStyles.field}>
      <span>Sport</span>
      <select value={value} onChange={(e) => onChange(e.target.value as Sport)} disabled={disabled}>
        <option value="football">Football</option>
        <option value="handball">Handball</option>
        <option value="basketball">Basketball</option>
        <option value="volleyball">Volleyball</option>
        <option value="icehockey">Ice Hockey</option>
        <option value="tennis">Tennis</option>
      </select>
    </label>
  );
}
